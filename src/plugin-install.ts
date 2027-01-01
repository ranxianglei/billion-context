// `bili plugin install|remove|list <agent>`: deploys the thin agent plugin
// (dist/agent/pi.js|omp.js) or the MCP shell (dist/mcp.js) into each host's
// native config, pointing at THIS billion-context install's absolute path —
// plugin and proxy always share one version. Every writer backs the target
// file up first and is idempotent. Config locations:
//   pi       ~/.pi/agent/settings.json   packages: [<abs package root>]
//   omp      ~/.omp/agent/config.yml     extensions: [<abs>/dist/agent/omp-native.js]
//   claude   `claude mcp add` (user scope; writes ~/.claude.json)
//   codex    ~/.codex/config.toml        [mcp_servers.bili]
//   opencode <cfg>/opencode.json{c}|config.json (highest-precedence existing; #927)
//            mcp.bili + native plugin dir + compaction.auto=false
//          (plugin entry #925: bare "billion-context" for npm installs — opencode
//           loads it via exports["./server"] and manages install/upgrade itself;
//           local shim dir for checkout/dev installs, which are not portable)
//   dsh      no file of its own — drives dsh's own plugin channel per profile
//            (`dsh plugin --profile <name> add|remove`, #966); profile copies
//            follow global self-updates via dsh-channel.refreshDshProfileBundles
//   kimi     $KIMI_CODE_HOME/plugins/managed/billion-context/kimi.plugin.json
//            + installed.json record (stdio MCP + SessionStart hook; config.toml
//            routing happens per-session, see src/kimi/)
//   hermes   ~/.hermes/plugins/billion-context/{plugin.yaml,__init__.py,bili.json}
//            (#958: Python plugin — hermes's CLI agent plugin API is Python-only;
//            it self-spawns/attaches a proxy and routes traffic via HTTPS_PROXY +
//            SSL_CERT_FILE (combined CA bundle), the same wire path as `bili hermes`;
//            enablement is delegated to `hermes plugins enable`)
//   zcode    <zcodeDataRoot>/cli/config.json  hooks.enabled + SessionStart hook +
//            mcp.servers.bili (stdio MCP); provider-store routing happens
//            per-session, see src/zcode/ (no URL frozen at install time)
//   workbuddy ~/.workbuddy/settings.json  env.CODEBUDDY_BASE_URL wraps the
//            product endpoint into the resident proxy + autoCompactEnabled
//            gate (pure wire mode — desktop-spawned CLI sessions run with
//            --strict-mcp-config, so no host tool face is possible, #7456)
// Installers throw on failure (bad/locked config, missing host CLI); the CLI
// layer catches, prints `bili plugin: <msg>` and exits 1.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyEdits, modify as jsoncModify, parse as jsoncParse, type ParseError } from "jsonc-parser";
import { resolveDshHome, resolveHermesHome, resolveKimiHome, resolvePiHome, readClaudeSettings, parseCodexToml, zcodeDataRoot } from "./client-config.js";
import { detectCcSwitch } from "./codex-integration/cc-switch.js";
import { assertCodexConfigLoads, codexHooksEnabledNote, findBiliCodexHook, planCodexHook, stripCodexHook } from "./codex-integration/hooks.js";
import { codexRouteOrigin, codexRouteRecordPath, desiredCodexRoute, planCodexRoute, readCodexRoute, readCodexRouteRecord, removeCodexRouteRecord, restoreCodexRoute, writeCodexRouteRecord } from "./codex-integration/route.js";
import { codexSkillStatus, installCodexSkill, removeCodexSkill } from "./codex-integration/skill.js";
import { inspectCodexIntegration, type CodexIntegrationReport } from "./codex-integration/status.js";
import { defaultServiceRecordPath, installProxyService, removeProxyService } from "./proxy-service/service.js";
import { stripBiliWrappers, vertexBaseUrlForLocation } from "./vertex.js";
import { resolveClaudeNativePort } from "./config.js";
import { isPidAlive, isProxyInstanceFile, lanePreferredPort, readProxyInstanceFile } from "./instance.js";
import { DSH_PACKAGE, dshBundleInstalled, dshHasLegacyManagedBlock, dshProfileDependsOnBili, dshProfileDepSpec, dshProfileDirs, isRegistryDepSpec, planDshSpawn, refreshDshProfileBundles, runDshPlugin, stripLegacyManagedBlock } from "./dsh-channel.js";
import { piNpmCopyRoot } from "./pi-channel.js";
import { clearOwnerLaneBackoff, fetchRegistryVersion } from "./update.js";
import { restoreKimiBackup, unrouteKimi } from "./kimi/native.js";
import { inspectZcodeRouting, resolveZcodeDataDir } from "./zcode/json-edit.js";
import { restoreZcodeBackup, unrouteZcode } from "./zcode/native.js";

/** Build a SessionStart hook command line that parses in every shell the
 *  supported agents run hooks through. Two Windows traps, both measured on
 *  Claude Code 2.1.282:
 *
 *  1. A backslash path is escape-eaten by POSIX shells — `D:\Dev\node\node.exe`
 *     becomes `D:Devnodenode.exe`, so the hook never starts the proxy while
 *     base_url already points at the fixed port (the session hangs instead of
 *     failing loudly). Forward slashes are accepted everywhere we emit for.
 *
 *  2. Quoting the COMMAND token is not portable:
 *
 *         form                     bash   PowerShell        cmd
 *         bare token                ok       ok             ok
 *         "quoted" first token      ok     PARSE ERR *      ok
 *         & "quoted" first token   ERR       ok            ERR
 *
 *     *PowerShell reads a leading quoted token as a STRING EXPRESSION: with an
 *     argument after it the whole command dies at parse time, and alone it
 *     exits 0 having run nothing — a silent no-op, worse than an error.
 *
 *     No spelling covers a spaced command path in all three, and the client's
 *     shell is not stable across versions anyway: #1376 probe-verified
 *     PowerShell on Claude Code 2.1.282, while #1902 measured cmd.exe on
 *     2.1.284 (`& was unexpected at this time.` — the lane silently never
 *     started). So shipped hooks must never emit a spaced COMMAND token at
 *     all: claude and kimi both pass a bare `node`, which every shell resolves
 *     through PATH — and claude cannot run without `node` on PATH in the first
 *     place (its npm shim invokes bare `node` itself, in the very environment
 *     the hook later inherits). The `&` fallback below stays for hypothetical
 *     spaced-head callers, but no shipped hook uses it. Exported for tests. */
export function portableHookCommand(exe: string, args: string[] = []): string {
    const fwd = (p: string): string => p.replaceAll("\\", "/");
    const quoteArg = (p: string): string => (/\s/.test(p) ? `"${p}"` : p);
    const head = fwd(exe);
    const tail = args.map((a) => quoteArg(fwd(a)));
    return /\s/.test(head) ? [`& "${head}"`, ...tail].join(" ") : [head, ...tail].join(" ");
}

export const PLUGIN_AGENTS = ["pi", "omp", "claude", "codex", "opencode", "dsh", "kimi", "hermes", "zcode", "workbuddy"] as const;
export type PluginAgent = (typeof PLUGIN_AGENTS)[number];

export function selfPackageRoot(): string {
    // #8131 / KDD #26: chunk-safe — this function now lives in a shared
    // dist/chunks/*.js, so the old fixed `dirname/..` (written for a flat
    // dist/plugin-install.js) resolved to dist/, not the package root.
    // Walk up until package.json (bounded); dev checkouts land at the repo
    // root, which carries it too.
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let hops = 0; hops < 6; hops++) {
        if (fs.existsSync(path.join(dir, "package.json"))) return dir;
        dir = path.dirname(dir);
    }
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function homeFile(rel: string, envOverride?: string): string {
    const raw = (envOverride !== undefined ? process.env[envOverride] : undefined)?.trim();
    const base = raw && raw.length > 0 ? raw : os.homedir();
    return path.join(base, rel);
}

// #1002: backup = the state before bili's LATEST write, but only when the
// file changed since bili's previous write — i.e. re-snapshot USER edits,
// never bili's own consecutive writes. That keeps the restore-on-remove
// chain intact (install → upgrade → remove still restores the user's
// pre-install value instead of bili's own output) while fixing the
// stale-forever backup: after any user edit, the next bili write re-snapshots.
// `<file>.bili-last` carries the hash of what bili last wrote; "unchanged"
// means the on-disk bytes still hash to that value.
function hashText(text: string): string {
    return crypto.createHash("sha256").update(text).digest("hex");
}

function backupBeforeWrite(file: string): void {
    if (!fs.existsSync(file)) return;
    const bak = `${file}.bili-bak`;
    let cur: string;
    try {
        cur = hashText(fs.readFileSync(file, "utf8"));
    } catch {
        return;
    }
    let prev: string | undefined;
    try {
        prev = fs.readFileSync(`${file}.bili-last`, "utf8").trim();
    } catch {}
    if (prev === cur && fs.existsSync(bak)) return;
    fs.copyFileSync(file, bak);
}

// One writer discipline for every config write bili performs: snapshot per
// backupBeforeWrite above, write, then record what we wrote so the NEXT
// write can tell bili's own output apart from a user edit.
function writeConfigText(file: string, text: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    backupBeforeWrite(file);
    fs.writeFileSync(file, text);
    try {
        fs.writeFileSync(`${file}.bili-last`, `${hashText(text)}\n`);
    } catch {}
}

function readJson(file: string): Record<string, unknown> {
    let text: string;
    try {
        text = fs.readFileSync(file, "utf8");
    } catch (err) {
        if ((err as { code?: string }).code === "ENOENT") return {};
        throw err;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (err) {
        throw new Error(`${file}: not valid JSON (${err instanceof Error ? err.message : String(err)}) — fix it or restore ${path.basename(file)}.bili-bak first; refusing to overwrite`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(`${file}: expected a JSON object at top level, refusing to overwrite`);
    }
    return parsed as Record<string, unknown>;
}

function writeJson(file: string, data: unknown): void {
    writeConfigText(file, JSON.stringify(data, null, 2) + "\n");
}

function requireDistFile(file: string): void {
    if (!fs.existsSync(file)) {
        process.stderr.write(`bili plugin: warning: ${file} does not exist yet (run \`npm run build\` in ${selfPackageRoot()}) — the entry will be dead until built\n`);
    }
}

// — pi ————————————————————————————————————————————————————————————————

function piSettingsFile(): string {
    return path.join(resolvePiHome(process.env), "settings.json");
}

// A packages entry is "ours" if it points at THIS install's package root,
// any other billion-context install (npm: form, node_modules path, or a
// dev checkout dir — separators in either style for Windows), or the legacy
// billion-context-pi package (0.1.x shipped as a separate package before the
// plugin moved into billion-context itself). install() replaces every match
// so exactly one bili plugin is live after `bili plugin install pi`.
export function isPiEntry(entry: string, root: string): boolean {
    return entry === root
        || /^npm:billion-context(-pi)?(@|$)/.test(entry)
        || /(^|[/\\])node_modules[/\\]billion-context(-pi)?([\/\\]|$)/.test(entry)
        || /(^|[/\\])billion-context(-pi)?$/.test(entry);
}

// Entries that load THIS package's pi plugin (billion-context proper).
// Legacy `billion-context-pi` entries are deliberately excluded: that is a
// separate older package — usually not installed, and it self-disables under
// BILLION_CONTEXT_PROXY — so treating it as "installed" wrongly suppressed
// the launcher's `-e` fallback and left pi with no plugin at all.
export function isBiliPiEntry(entry: string, root: string): boolean {
    return entry === root
        || /^npm:billion-context(@|$)/.test(entry)
        || /(^|[/\\])node_modules[/\\]billion-context([\/\\]|$)/.test(entry)
        || /(^|[/\\])billion-context$/.test(entry);
}

// #925 pi form of the npm-standard entry: for npm installs (package root
// under node_modules) the settings entry is the pi-managed npm spec, not
// the machine-local abs path — pi auto-installs it at startup (resource
// loader resolve() installs missing npm sources), `pi update` upgrades it,
// and the config survives node prefix moves across machines. A dev/checkout
// install keeps the abs root (pi loads local package dirs directly).
export const PI_NPM_ENTRY = "npm:billion-context";

export function piEntryFor(root: string): string {
    return isNpmInstallForm(root) ? PI_NPM_ENTRY : root;
}

// #3131: pi's packages[] legally mixes string specs ("npm:x", package paths)
// with object entries ({source: "…"}). Only STRING entries can identify a
// bili install, so every matcher works on strings alone. The old code ran
// the whole array through String() and wrote it back — each object became
// "[object Object]" and users' local packages were silently destroyed.
export function piPackageStrings(packages: unknown): string[] {
    return Array.isArray(packages) ? packages.filter((p): p is string => typeof p === "string") : [];
}

function isBiliPiString(p: unknown, root: string): boolean {
    return typeof p === "string" && isPiEntry(p, root);
}

export type LaneInstallSpec =
    | { kind: "version"; value: string }
    | { kind: "git"; root: string; ref: string; label: string };

function piInstall(spec?: LaneInstallSpec): string {
    const root = selfPackageRoot();
    const file = piSettingsFile();
    const settings = readJson(file);
    const rawPackages = Array.isArray(settings.packages) ? (settings.packages as unknown[]) : [];
    const strings = piPackageStrings(settings.packages);
    let entry: string;
    let specNote = "";
    if (spec?.kind === "version") {
        // pi-managed PINNED spec: pi installs billion-context@<ver> itself at
        // startup and `pi update` honors the pin (it keeps the @ver suffix),
        // so the lane stays on the chosen version across node prefix moves.
        entry = `npm:billion-context@${spec.value}`;
        specNote = ` (pinned npm spec — pi installs billion-context@${spec.value} at startup; \`pi update\` keeps the pin)`;
    } else if (spec?.kind === "git") {
        if (!fs.existsSync(path.join(spec.root, "package.json"))) {
            throw new Error(`pi: git spec copy not found or incomplete: ${spec.root} (rebuild it — the lane copy is missing package.json)`);
        }
        entry = path.resolve(spec.root);
        specNote = ` (git pin: ${spec.label} -> ${entry}; machine-local, like a checkout install)`;
    } else {
        entry = piEntryFor(root);
    }
    if (strings.includes(entry)) return `pi: already installed (${file})`;
    const removed = strings.filter((p) => isPiEntry(p, root));
    const kept = rawPackages.filter((p) => !isBiliPiString(p, root));
    kept.push(entry);
    settings.packages = kept;
    writeJson(file, settings);
    // #788: dropped entries must be visible — silently replacing a documented
    // setup (npm:billion-context-pi) left users with no compression and no
    // idea their config changed. Project-scope reminder mirrors the opencode
    // installer's LOCAL-scope note: a `pi install -l` entry lives in
    // <project>/.pi/settings.json, which this global strip never touches.
    const note = removed.length > 0
        ? `\npi: replaced existing entries: ${removed.join(", ")}`
          + "\npi: also check <project>/.pi/settings.json — a project-scope billion-context-pi entry (pi install -l) lives there, not in this global settings"
        : "";
    const form = entry === PI_NPM_ENTRY ? " (pi-managed — pi installs it; the proxy self-refreshes it via `pi update --extension npm:billion-context`, or run that manually)" : "";
    return `pi: installed -> ${file} packages += ${entry}${specNote}${form}${note}`;
}

function piRemove(): string {
    const root = selfPackageRoot();
    const file = piSettingsFile();
    const settings = readJson(file);
    const rawPackages = Array.isArray(settings.packages) ? (settings.packages as unknown[]) : [];
    const removed = piPackageStrings(settings.packages).filter((p) => isPiEntry(p, root));
    if (removed.length === 0) return `pi: not installed (${file})`;
    settings.packages = rawPackages.filter((p) => !isBiliPiString(p, root));
    writeJson(file, settings);
    // #788: same visibility rule as install — removed entries are reported.
    return `pi: removed from ${file}\npi: removed entries: ${removed.join(", ")}`;
}

function piStatus(): string {
    const root = selfPackageRoot();
    const list = piPackageStrings(readJson(piSettingsFile()).packages);
    // Any entry that loads THIS package's plugin counts (npm: form or abs
    // root); the legacy billion-context-pi package deliberately does not.
    return list.some((p) => isBiliPiEntry(p, root) || p === piEntryFor(root)) ? "installed" : "not installed";
}

// — omp ———————————————————————————————————————————————————————————————

// An extensions entry that loads the bili omp plugin (any install): a path
// ending in dist/agent/omp.js (thin launcher-mode form) or
// dist/agent/omp-native.js (self-spawning native form, #957). Shared by
// install/remove/status and the launcher's loader check so all four agree on
// what "installed" means.
const OMP_ENTRY_RE = /[\\/]dist[\\/]agent[\\/]omp(-native)?\.js$/;

// Line indices of the `- ` items inside the top-level `extensions:` block.
// The block starts at the column-0 `extensions:` key and ends at the first
// non-blank, non-comment line that is not a list item. Returns [] when there
// is no top-level key or when it appears more than once (ambiguous — refuse
// to guess). Matching is scoped to this block, so a same-valued line under
// any other key is never counted as installed and never removed.
function ompExtensionItemLines(text: string): number[] {
    const lines = text.split("\n");
    let keyIdx = -1;
    for (let i = 0; i < lines.length; i++) {
        if (/^extensions:(\s+(#.*)?)?$/.test(lines[i]!)) {
            if (keyIdx !== -1) return [];
            keyIdx = i;
        }
    }
    if (keyIdx === -1) return [];
    const items: number[] = [];
    for (let i = keyIdx + 1; i < lines.length; i++) {
        const t = lines[i]!.trimStart();
        if (t === "" || t.startsWith("#")) continue;
        if (t === "-" || t.startsWith("- ")) items.push(i);
        else break;
    }
    return items;
}

// The config.yml the plugin commands read/write. When PI_CODING_AGENT_DIR
// points at a bili overlay (<home>-bili, created by `bili omp`), redirect to
// the real home: the overlay's config.yml may be a stale copy (a merge
// conflict leaves a .bili-conflict instead of the live file), so editing it
// would silently miss the real config. A note is printed so the user sees
// which file was actually touched.
function ompConfigFile(): string {
    const raw = process.env.PI_CODING_AGENT_DIR?.trim();
    if (raw && raw.length > 0) {
        if (raw.endsWith("-bili") && raw.length > "-bili".length) {
            const realHome = raw.slice(0, -"-bili".length);
            process.stderr.write(
                `bili plugin: PI_CODING_AGENT_DIR points at the bili overlay ${raw} — operating on the real omp home ${realHome} instead\n`,
            );
            return path.join(realHome, "config.yml");
        }
        return path.join(raw, "config.yml");
    }
    return path.join(os.homedir(), ".omp", "agent", "config.yml");
}

function ompExtensionPath(): string {
    return path.join(selfPackageRoot(), "dist", "agent", "omp-native.js");
}

function ompEntryValue(line: string): string {
    return line.replace(/#.*$/, "").trim().replace(/^-\s*/, "").replace(/^["']|["']$/g, "").trim();
}

// A bili omp entry that actually loads: matches our entry shape AND the target
// file exists on disk (stale entries from a moved install don't count).
function ompEntryLoadable(value: string): boolean {
    return OMP_ENTRY_RE.test(value) && fs.existsSync(value);
}

function ompRemove(): string {
    const file = ompConfigFile();
    if (!fs.existsSync(file)) return `omp: not installed (${file})`;
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split("\n");
    const drop = new Set(
        ompExtensionItemLines(text).filter((i) => OMP_ENTRY_RE.test(ompEntryValue(lines[i]!))),
    );
    if (drop.size === 0) return `omp: not installed (${file})`;
    const cleaned = lines.filter((_, i) => !drop.has(i)).join("\n");
    writeConfigText(file, cleaned);
    return `omp: removed from ${file}`;
}

function ompInstall(): string {
    const file = ompConfigFile();
    const entry = ompExtensionPath();
    requireDistFile(entry);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    // Exactly one bili owner after install (#957): a lone native entry → done.
    // Any other bili entry — pre-#957 thin dist/agent/omp.js installs or stale
    // duplicates — is dropped and replaced by the insert below, so an old
    // install upgrades to native mode on re-install.
    let replaced: string[] = [];
    {
        const lines = text.split("\n");
        const ours = new Set<number>();
        for (const i of ompExtensionItemLines(text)) {
            const v = ompEntryValue(lines[i]!);
            if (!OMP_ENTRY_RE.test(v)) continue;
            ours.add(i);
            if (v !== entry) replaced.push(v);
        }
        if (ours.size === 1 && [...ours].every((i) => ompEntryValue(lines[i]!) === entry)) {
            return `omp: already installed (${file})`;
        }
        if (ours.size > 0) text = lines.filter((_, i) => !ours.has(i)).join("\n");
    }
    const keyCount = (text.match(/^extensions:/gm) ?? []).length;
    if (keyCount > 1) throw new Error(`${file}: multiple \`extensions:\` keys — fix the file first, refusing to edit`);
    if (/^extensions:\s*\S/m.test(text) && !/^extensions:\s*$/m.test(text)) {
        throw new Error(`${file}: \`extensions:\` uses flow style or an inline value; convert it to a block list first, refusing to edit`);
    }
    let out: string;
    const extMatch = /^extensions:\s*$/m.exec(text);
    if (extMatch !== null) {
        const afterKey = text.indexOf("\n", extMatch.index);
        const rest = afterKey < 0 ? "" : text.slice(afterKey + 1);
        const firstNonList = rest.search(/^(?!\s*-\s)\S/m);
        const existingIndent = /^(\s*)-\s\S/m.exec(rest)?.[1] ?? "  ";
        let head: string;
        let tail: string;
        if (firstNonList >= 0) {
            head = text.slice(0, afterKey + 1 + firstNonList);
            tail = text.slice(afterKey + 1 + firstNonList);
        } else {
            head = text.length === 0 || text.endsWith("\n") ? text : text + "\n";
            tail = "";
        }
        out = `${head}${existingIndent}- ${entry}\n${tail}`;
    } else {
        out = text.endsWith("\n") || text.length === 0 ? text : text + "\n";
        out += `extensions:\n  - ${entry}\n`;
    }
    const outLines = out.split("\n");
    const occurrences = ompExtensionItemLines(out).filter((i) => ompEntryValue(outLines[i]!) === entry).length;
    if (occurrences !== 1) {
        throw new Error(`${file}: edit would leave ${occurrences} copies of the entry — aborting without writing`);
    }
    backupBeforeWrite(file);
    fs.writeFileSync(file, out);
    try {
        fs.writeFileSync(`${file}.bili-last`, `${hashText(out)}\n`);
    } catch {}
    const note = replaced.length > 0 ? ` (replaced ${replaced.join(", ")})` : "";
    return `omp: installed -> ${file} extensions += ${entry}${note}`;
}

function ompStatus(): string {
    const file = ompConfigFile();
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const lines = text.split("\n");
    let broken = false;
    for (const i of ompExtensionItemLines(text)) {
        const v = ompEntryValue(lines[i]!);
        if (!OMP_ENTRY_RE.test(v)) continue;
        if (fs.existsSync(v)) return "installed";
        broken = true;
    }
    return broken ? "broken" : "not installed";
}

/** True when the given omp home's config.yml carries a bili plugin entry
 *  whose target file still exists on disk. The launcher uses this to decide
 *  whether `-e dist/agent/omp.js` is needed (omp does NOT ship the plugin):
 *  a loadable entry means omp already loads it — adding `-e` too would
 *  double-register the same tools/commands. Entries pointing at stale
 *  install paths (file gone) don't count: omp fails to load those, so the
 *  launcher must supply the working plugin itself. */
export function ompPluginLoadedFrom(ompHome: string): boolean {
    try {
        const text = fs.readFileSync(path.join(ompHome, "config.yml"), "utf8");
        const lines = text.split("\n");
        return ompExtensionItemLines(text).some((i) => ompEntryLoadable(ompEntryValue(lines[i]!)));
    } catch {
        return false;
    }
}

// — claude —————————————————————————————————————————————————————————————

const CLAUDE_EXEC_TIMEOUT_MS = 15000;

function claudeMcpJson(): string {
    return homeFile(".claude.json", "CLAUDE_CONFIG_DIR");
}

/** ~/.claude/settings.json honoring CLAUDE_CONFIG_DIR (claude replaces the
 *  whole ~/.claude directory when it is set). The #964 managed block lives
 *  here — env.ANTHROPIC_BASE_URL / env.DISABLE_AUTO_COMPACT /
 *  hooks.SessionStart. */
export function claudeSettingsFile(env: NodeJS.ProcessEnv = process.env): string {
    const raw = env.CLAUDE_CONFIG_DIR?.trim();
    const base = raw && raw.length > 0 ? raw : path.join(os.homedir(), ".claude");
    return path.join(base, "settings.json");
}

// #1146: /acp-cache for claude. Claude Code has no in-process command API —
// the host's user-level MARKDOWN slash command (<configdir>/commands/<name>.md)
// is the only seam, and it is model-mediated: the file's body expands into a
// prompt that drives the bili acp_cache MCP tool, whose output the model pastes
// back. Ownership is content-based (like the codex block): install never
// clobbers a foreign/edited file, remove deletes only our exact template.
export const CLAUDE_ACP_CACHE_COMMAND = `---
description: billion-context prompt-cache reconciliation report (same as the acp_cache tool)
---
Run the \`acp_cache\` tool provided by the \`bili\` MCP server now. If the arguments below contain the word "full", call it with detail:"full"; otherwise call it with no arguments. Then paste the tool's complete output verbatim in a fenced code block — do not summarize, translate, reorder, or omit anything. If the tool is unavailable, reply exactly: bili: acp_cache tool not available (is the bili MCP server registered?)

Arguments: $ARGUMENTS
`;

/** <CLAUDE_CONFIG_DIR|~/.claude>/commands/acp-cache.md (claude replaces the
 *  whole directory when CLAUDE_CONFIG_DIR is set — same rule as settings.json). */
export function claudeAcpCacheCommandFile(env: NodeJS.ProcessEnv = process.env): string {
    return path.join(path.dirname(claudeSettingsFile(env)), "commands", "acp-cache.md");
}

/** True for a base-URL value written by a bili managed block: loopback
 *  /bili/-wrapped upstream. Any port matches — an older install's port differs
 *  from the current one, and both are ours to rewrite. The optional
 *  `<protocol>/` segment covers the Vertex form (/bili/anthropic/<url>). */
export function isBiliClaudeBaseUrl(value: unknown): boolean {
    if (typeof value !== "string") return false;
    return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/bili\/(?:[a-z][a-z0-9-]*\/)?https?:\/\//.test(value);
}

/** Disk evidence that the Claude Desktop app is installed — the host whose
 *  Code tab overrides ANTHROPIC_BASE_URL for its embedded Claude Code
 *  (#2290), silently voiding the managed block's routing while its
 *  DISABLE_AUTO_COMPACT still applies. Conservative by design: well-known
 *  install locations only (portable installs exist), so callers treat a hit
 *  as an advisory input and a miss as absence-of-evidence, never an error.
 *  Injectable for tests. */
export function claudeDesktopPresent(opts: { platform?: string; localAppData?: string; home?: string; appRoots?: string[] } = {}): boolean {
    const platform = opts.platform ?? process.platform;
    const home = opts.home ?? os.homedir();
    if (platform === "win32") {
        const lad = opts.localAppData ?? process.env.LOCALAPPDATA;
        if (lad === undefined || lad.length === 0) return false;
        return fs.existsSync(path.join(lad, "Programs", "Claude"));
    }
    if (platform === "darwin") {
        const roots = opts.appRoots ?? ["/Applications"];
        return [...roots, path.join(home, "Applications")].some((r) => fs.existsSync(path.join(r, "Claude.app")));
    }
    return false;
}

/** The loopback origin a managed block bakes in: the explicit native port when
 *  set (#964), else the current zone preference. Exported so the Vertex and the
 *  plain variable are always written for the SAME port. */
export function claudeNativeOrigin(env: NodeJS.ProcessEnv = process.env): string {
    return `http://127.0.0.1:${resolveClaudeNativePort(env) ?? lanePreferredPort("claude", env)}`;
}

export function claudeNativeBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
    return claudeNativeBaseUrlForOrigin(claudeNativeOrigin(env), undefined, env);
}

/** Vertex (Claude Code's third-party lane): the managed block has to pin
 *  ANTHROPIC_VERTEX_BASE_URL too, because with CLAUDE_CODE_USE_VERTEX=1 the
 *  client ignores the ANTHROPIC_BASE_URL the block bakes in — a native install
 *  without this key calls Google directly and never touches bili.
 *
 *  Resolved the way the client itself resolves it: settings.json env block
 *  first, then process env (readClaudeSettings). Returns undefined when the lane
 *  is not on Vertex or no host is derivable, in which case the block leaves the
 *  key alone.
 *
 *  The URL is protocol-qualified (/bili/anthropic/<url>) in mirror of
 *  launcher.ts's wrapUpstream(origin, upstream, "anthropic") — copied rather than
 *  imported because launcher.ts already imports this module.
 *
 *  Idempotent by construction: an existing value may be OUR OWN managed URL
 *  (install, then the SessionStart repin, then every launch after that), so it is
 *  unwrapped before being treated as an endpoint. Without that, each repin nests
 *  another /bili/anthropic/ layer, and the nested hop targets the proxy's own port
 *  — denied as a self-tunnel (403 detail:"self"). */
export function claudeNativeVertexBaseUrl(origin: string, env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir(), cwd: string = process.cwd()): string | undefined {
    let settings;
    try {
        settings = readClaudeSettings(homeDir, cwd, env);
    } catch {
        return undefined;
    }
    if (settings.vertexEnabled !== true) return undefined;
    const configured = typeof settings.vertexBaseUrl === "string" ? settings.vertexBaseUrl.trim() : "";
    const upstream = vertexBaseUrlForLocation(settings.vertexRegion, configured.length > 0 ? stripBiliWrappers(configured) : undefined);
    if (upstream === null) return undefined;
    return origin.replace(/\/+$/, "") + "/bili/anthropic/" + upstream.replace(/\/+$/, "");
}

/** #1660: the wrapped base URL for an arbitrary live origin — the
 *  SessionStart hook's drift-repair path (the managed block must follow the
 *  lane's zone-drifted port). `upstream`, when given, overrides the default
 *  resolution (BILI_CLAUDE_UPSTREAM > https://api.anthropic.com) — pass the
 *  UNWRAPPED value of the current settings URL to preserve a relay an
 *  earlier install baked in. */
export function claudeNativeBaseUrlForOrigin(origin: string, upstream: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
    const relay = env.BILI_CLAUDE_UPSTREAM?.trim();
    const base = (upstream !== undefined && upstream.length > 0
        ? upstream
        : relay && relay.length > 0
          ? relay
          : "https://api.anthropic.com").replace(/\/+$/, "");
    const prefix = origin.replace(/\/+$/, "") + "/bili/";
    return base.startsWith(prefix) ? base : prefix + base;
}

/** The inverse of the wrap: strip a bili wrapper (any loopback port) from a
 *  base URL. Returns undefined for anything not written by us. */
export function unwrapBiliBaseUrl(value: string): string | undefined {
    const m = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/bili\/(https?:\/\/.+)$/.exec(value);
    return m ? m[1] : undefined;
}

/** #5369: upstream to bake at INSTALL time. An explicit BILI_CLAUDE_UPSTREAM
 *  override wins — return undefined so claudeNativeBaseUrlForOrigin's default
 *  resolution picks the env relay up (documented override semantics). Without
 *  the override, preserve what an earlier install or the user already pointed
 *  at: the relay wrapped into the current value, or a plain http(s) relay. */
export function claudeInstallUpstream(existingBaseUrl: unknown, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const relay = env.BILI_CLAUDE_UPSTREAM?.trim();
    if (relay !== undefined && relay.length > 0) return undefined;
    const raw = typeof existingBaseUrl === "string" ? existingBaseUrl.trim() : undefined;
    if (!raw) return undefined;
    return unwrapBiliBaseUrl(raw) ?? (raw.startsWith("http") ? raw : undefined);
}

/** #1660: SessionStart drift-repair — repin the managed block's
 *  ANTHROPIC_BASE_URL to `origin` (the lane's live zone port, which the +1
 *  ladder may have drifted off the last install's baked port). The wrapped
 *  upstream is PRESERVED from the current value unless BILI_CLAUDE_UPSTREAM
 *  overrides it; a foreign ANTHROPIC_BASE_URL is never touched (same rule as
 *  install). Also upserts the SessionStart hook, keeping a stale command
 *  fresh across upgrades. Returns the change notes for the hook's log;
 *  never throws, and writes only when the file actually changes. */
export function repinClaudeManagedBaseUrl(origin: string, env: NodeJS.ProcessEnv = process.env): string[] {
    const file = claudeSettingsFile(env);
    const settings = readJson(file);
    const cur = (settings.env as Record<string, unknown> | undefined)?.ANTHROPIC_BASE_URL;
    const baseUrl = claudeNativeBaseUrlForOrigin(origin, typeof cur === "string" ? unwrapBiliBaseUrl(cur) : undefined, env);
    // Drift repair covers the Vertex variable too: the block's port drifts the same
    // way, and under CLAUDE_CODE_USE_VERTEX=1 that is the variable the client reads.
    const vertexBaseUrl = claudeNativeVertexBaseUrl(origin, env);
    // #1902: bare `node`, PATH-resolved by whichever client shell runs the hook.
    const hookCommand = portableHookCommand("node", [path.join(selfPackageRoot(), "dist", "claude-native-bootstrap.js")]);
    // #5095: repin may run from an older dist tree mid-upgrade; never bake a
    // command pointing at a file that is not there.
    const subagentHookJs = path.join(selfPackageRoot(), "dist", "claude-subagent-hook.js");
    const subagentHookCommand = fs.existsSync(subagentHookJs) ? portableHookCommand("node", [subagentHookJs]) : undefined;
    const { data, notes } = applyClaudeManagedBlock(settings, { baseUrl, hookCommand, ...(subagentHookCommand !== undefined ? { subagentHookCommand } : {}), ...(vertexBaseUrl !== undefined ? { vertexBaseUrl } : {}) });
    if (JSON.stringify(data) !== JSON.stringify(settings)) writeJson(file, data);
    return notes;
}

/** #1821: the live origin of the managed block — the port the last SessionStart
 *  hook repinned, i.e. what a RUNNING claude session dials. Undefined when the
 *  settings file holds no bili-managed ANTHROPIC_BASE_URL (foreign or absent). */
export function readClaudeManagedBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const cur = (readJson(claudeSettingsFile(env)).env as Record<string, unknown> | undefined)?.ANTHROPIC_BASE_URL;
    if (typeof cur !== "string" || !isBiliClaudeBaseUrl(cur)) return undefined;
    const i = cur.indexOf("/bili/");
    return i > 0 ? cur.slice(0, i) : undefined;
}

/** Pure merge of the #964 managed block into parsed settings (install path).
 *  Never clobbers user keys: a foreign ANTHROPIC_BASE_URL or a non-"1"
 *  DISABLE_AUTO_COMPACT is reported and skipped, not overwritten. Returns the
 *  mutated copy plus human notes. Exported for tests. */
export function applyClaudeManagedBlock(settings: Record<string, unknown>, opts: { baseUrl: string; hookCommand: string; vertexBaseUrl?: string; subagentHookCommand?: string }): { data: Record<string, unknown>; notes: string[] } {
    const data = structuredClone(settings);
    const notes: string[] = [];
    const env = (data.env !== null && typeof data.env === "object" && !Array.isArray(data.env) ? data.env : {}) as Record<string, unknown>;
    const cur = env.ANTHROPIC_BASE_URL;
    const relay = process.env.BILI_CLAUDE_UPSTREAM?.trim();
    const isRelayMatch = relay !== undefined && relay.length > 0 && typeof cur === "string" && cur.replace(/\/+$/, "") === relay.replace(/\/+$/, "");
    const isWrappingCur = typeof cur === "string" && unwrapBiliBaseUrl(opts.baseUrl) === cur.replace(/\/+$/, "");
    if (cur === undefined || cur === null || isBiliClaudeBaseUrl(cur) || isRelayMatch || isWrappingCur) {
        if (cur !== opts.baseUrl) {
            env.ANTHROPIC_BASE_URL = opts.baseUrl;
            notes.push("env.ANTHROPIC_BASE_URL pinned to the bili proxy");
        }
    } else {
        notes.push(`env.ANTHROPIC_BASE_URL left untouched (foreign value ${JSON.stringify(cur)} — unset it or set BILI_CLAUDE_UPSTREAM, then reinstall)`);
    }
    // Vertex AI: same rules, second variable. Pinned only when the caller resolved
    // one (the lane is on Vertex); a foreign value is reported, never clobbered.
    if (opts.vertexBaseUrl !== undefined) {
        const curVertex = env.ANTHROPIC_VERTEX_BASE_URL;
        if (curVertex === undefined || curVertex === null || isBiliClaudeBaseUrl(curVertex)) {
            if (curVertex !== opts.vertexBaseUrl) {
                env.ANTHROPIC_VERTEX_BASE_URL = opts.vertexBaseUrl;
                notes.push("env.ANTHROPIC_VERTEX_BASE_URL pinned to the bili proxy (Vertex AI lane)");
            }
        } else {
            notes.push(`env.ANTHROPIC_VERTEX_BASE_URL left untouched (foreign value ${JSON.stringify(curVertex)} — Vertex traffic will bypass bili; unset it and reinstall to route it)`);
        }
    }
    const dac = env.DISABLE_AUTO_COMPACT;
    const isBiliManaged = isBiliClaudeBaseUrl(env.ANTHROPIC_BASE_URL) || (opts.vertexBaseUrl !== undefined && isBiliClaudeBaseUrl(env.ANTHROPIC_VERTEX_BASE_URL));
    if (isBiliManaged) {
        if (dac === undefined || dac === null || dac === "1") {
            if (dac !== "1") {
                env.DISABLE_AUTO_COMPACT = "1";
                notes.push("env.DISABLE_AUTO_COMPACT=1 (bili owns compression; manual /compact survives)");
            }
        } else {
            notes.push(`env.DISABLE_AUTO_COMPACT left untouched (foreign value ${JSON.stringify(dac)})`);
        }
    } else if (dac === "1") {
        // Pre-fix installs wrote DISABLE_AUTO_COMPACT=1 even when the URL stayed
        // foreign, so an upgrade alone would keep native auto-compaction OFF while
        // bili is bypassed — the original deadlock survives. The key is bili-owned
        // (remove strips it), so drop only the harmful sticky value and say so;
        // .bili-bak keeps it restorable.
        delete env.DISABLE_AUTO_COMPACT;
        notes.push(`env.DISABLE_AUTO_COMPACT removed (leftover "1" from a pre-fix install — bili bypasses this session, so native auto-compaction is restored; restore from .bili-bak if you set it yourself)`);
    } else {
        notes.push(`env.DISABLE_AUTO_COMPACT left untouched (bili proxy bypassed — foreign ANTHROPIC_BASE_URL)`);
    }
    if (Object.keys(env).length > 0) data.env = env;

    const hooks = (data.hooks !== null && typeof data.hooks === "object" && !Array.isArray(data.hooks) ? data.hooks : {}) as Record<string, unknown>;
    const sessionStart = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
    if (!sessionStart.some(isOursSessionStartEntry)) {
        sessionStart.push({ hooks: [{ type: "command", command: opts.hookCommand }] });
        hooks.SessionStart = sessionStart;
        data.hooks = hooks;
        notes.push("hooks.SessionStart += bili proxy bootstrap");
    } else if (refreshOurHookCommands(sessionStart, opts.hookCommand, isOursSessionStartEntry)) {
        data.hooks = hooks;
        notes.push("hooks.SessionStart refreshed to the current hook command");
    }
    // #5095 (D1-C): the SubagentStart lane-token hook. Optional in opts so
    // library callers (tests) stay unchanged; both production callers
    // (plugin install + SessionStart repin) always pass it, so existing
    // installs gain the hook on their next bootstrap run without a
    // reinstall. A user's own SubagentStart entries are never touched —
    // ours is appended only when no bili entry is present.
    if (opts.subagentHookCommand !== undefined) {
        const subagentStart = Array.isArray(hooks.SubagentStart) ? hooks.SubagentStart : [];
        if (!subagentStart.some(isOursSubagentStartEntry)) {
            subagentStart.push({ hooks: [{ type: "command", command: opts.subagentHookCommand }] });
            hooks.SubagentStart = subagentStart;
            data.hooks = hooks;
            notes.push("hooks.SubagentStart += bili subagent lane token hook (#5095)");
        } else if (refreshOurHookCommands(subagentStart, opts.subagentHookCommand, isOursSubagentStartEntry, isOurSubagentHookCommand)) {
            data.hooks = hooks;
            notes.push("hooks.SubagentStart refreshed to the current hook command");
        }
    }
    return { data, notes };
}

/** A hook command naming our bootstrap script. Match on the script name
 *  rather than the whole string: the emitted form changes across releases. */
function isOurHookCommand(command: unknown): command is string {
    return typeof command === "string" && /claude-native-bootstrap\.(?:js|mjs|ts)["']?$/.test(command);
}

/** #5095 (D1-C): a hook command naming our SubagentStart lane-token hook. */
function isOurSubagentHookCommand(command: unknown): command is string {
    return typeof command === "string" && /claude-subagent-hook\.(?:js|mjs|ts)["']?$/.test(command);
}

/** Rewrite every hook command we own to `command`, in place; true if any
 *  changed. The entry above is appended only when no bili entry is present,
 *  so without this a settings file written by an older release keeps its old
 *  command forever — and a command a client shell cannot run hangs every
 *  session with no log to say why. */
function refreshOurHookCommands(entries: unknown[], command: string, isOurs: (entry: unknown) => boolean, ownsCommand: (command: unknown) => boolean = isOurHookCommand): boolean {
    let changed = false;
    for (const entry of entries) {
        if (!isOurs(entry)) continue;
        for (const h of (entry as { hooks: unknown[] }).hooks) {
            const hook = h as { command?: unknown };
            const cur = hook.command;
            if (ownsCommand(cur) && cur !== command) {
                hook.command = command;
                changed = true;
            }
        }
    }
    return changed;
}

/** A SessionStart entry we wrote: any hook command naming our bootstrap
 *  script (path may differ across installs/upgrades). */
export function isOursSessionStartEntry(entry: unknown): boolean {
    const hooks = (entry !== null && typeof entry === "object" && !Array.isArray(entry) ? (entry as { hooks?: unknown }).hooks : undefined);
    if (!Array.isArray(hooks)) return false;
    return hooks.some((h) => h !== null && typeof h === "object" && isOurHookCommand((h as { command?: unknown }).command));
}

/** #5095 (D1-C): a SubagentStart entry we wrote: any hook command naming
 *  our lane-token hook script. */
function isOursSubagentStartEntry(entry: unknown): boolean {
    const hooks = (entry !== null && typeof entry === "object" && !Array.isArray(entry) ? (entry as { hooks?: unknown }).hooks : undefined);
    if (!Array.isArray(hooks)) return false;
    return hooks.some((h) => h !== null && typeof h === "object" && isOurSubagentHookCommand((h as { command?: unknown }).command));
}

/** Pure strip of the managed block (remove path) — returns the cleaned copy
 *  and what was removed. DISABLE_AUTO_COMPACT is dropped only when it is the
 *  value we wrote ("1"); a .bili-bak with a pre-install value restores it in
 *  the caller. Exported for tests. */
export function stripClaudeManagedBlock(settings: Record<string, unknown>): { data: Record<string, unknown>; removed: string[] } {
    const data = structuredClone(settings);
    const removed: string[] = [];
    const env = (data.env !== null && typeof data.env === "object" && !Array.isArray(data.env) ? data.env : undefined) as Record<string, unknown> | undefined;
    if (env !== undefined) {
        if (isBiliClaudeBaseUrl(env.ANTHROPIC_BASE_URL)) {
            delete env.ANTHROPIC_BASE_URL;
            removed.push("env.ANTHROPIC_BASE_URL");
        }
        if (env.DISABLE_AUTO_COMPACT === "1") {
            delete env.DISABLE_AUTO_COMPACT;
            removed.push("env.DISABLE_AUTO_COMPACT");
        }
        // Vertex (phase 1, decision 4): the managed block pins this key too, so
        // removal has to take it back — otherwise `bili plugin remove claude`
        // leaves the client pointed at a /bili/ URL that no longer serves it. A
        // foreign endpoint is the user's and stays, same rule as install.
        if (isBiliClaudeBaseUrl(env.ANTHROPIC_VERTEX_BASE_URL)) {
            delete env.ANTHROPIC_VERTEX_BASE_URL;
            removed.push("env.ANTHROPIC_VERTEX_BASE_URL");
        }
        if (Object.keys(env).length === 0) delete data.env;
    }
    const hooks = (data.hooks !== null && typeof data.hooks === "object" && !Array.isArray(data.hooks) ? data.hooks : undefined) as Record<string, unknown> | undefined;
    if (hooks !== undefined && Array.isArray(hooks.SessionStart)) {
        const kept = (hooks.SessionStart as unknown[]).filter((e) => !isOursSessionStartEntry(e));
        if (kept.length !== (hooks.SessionStart as unknown[]).length) {
            removed.push("hooks.SessionStart entry");
            if (kept.length > 0) hooks.SessionStart = kept;
            else delete hooks.SessionStart;
            if (Object.keys(hooks).length === 0) delete data.hooks;
        }
    }
    if (hooks !== undefined && Array.isArray(hooks.SubagentStart)) {
        // #5095 (D1-C): our lane-token hook leaves with the managed block;
        // a user's own SubagentStart entries stay.
        const kept = (hooks.SubagentStart as unknown[]).filter((e) => !isOursSubagentStartEntry(e));
        if (kept.length !== (hooks.SubagentStart as unknown[]).length) {
            removed.push("hooks.SubagentStart entry");
            if (kept.length > 0) hooks.SubagentStart = kept;
            else delete hooks.SubagentStart;
            if (Object.keys(hooks).length === 0) delete data.hooks;
        }
    }
    return { data, removed };
}

/** True when the managed settings block (the static ANTHROPIC_BASE_URL) is
 *  present — the `bili claude` launcher consults this to override the static
 *  URL with its own ephemeral proxy (coexistence, #964 item 5). */
export function claudeNativeInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
    try {
        const data = readJson(claudeSettingsFile(env));
        return isBiliClaudeBaseUrl((data.env as Record<string, unknown> | undefined)?.ANTHROPIC_BASE_URL);
    } catch {
        return false;
    }
}

// Windows: npm global shims are .cmd/.bat — direct spawn is EINVAL, so
// route through the shell with per-token quoting (same handling as
// detectOpencodeMajor below). % is doubled because cmd.exe still expands
// env vars inside quoted tokens.
function runClaudeCli(claude: string, args: string[]): void {
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(claude)) {
        const q = (s: string) => `"${s.replaceAll("%", "%%")}"`;
        execFileSync([claude, ...args].map(q).join(" "), { shell: true, stdio: ["ignore", "pipe", "pipe"], timeout: CLAUDE_EXEC_TIMEOUT_MS, windowsHide: true });
    } else {
        execFileSync(claude, args, { stdio: ["ignore", "pipe", "pipe"], timeout: CLAUDE_EXEC_TIMEOUT_MS, windowsHide: true });
    }
}

// CLAUDE overrides the claude binary path (absolute path for sandboxed
// setups; a guaranteed-missing file in tests so the failure path stays
// deterministic even on machines that have the real CLI).
/** Resolve a bare CLI name to its real path on Windows — Node's spawn
 *  never consults PATHEXT, so a bare `claude` (→ claude.cmd / claude.exe)
 *  would ENOENT before runClaudeCli ever sees the .cmd. Uses where.exe; on
 *  failure or non-Windows the input is returned untouched (the original
 *  ENOENT error stays truthful). The resolver is injectable so tests never
 *  depend on a real where.exe spawn finishing in time (#1445).
 *
 *  #1902: npm's global dir ships three shims side by side — the extensionless
 *  POSIX script FIRST, then .cmd, then .ps1 — and Node cannot spawn the
 *  extensionless one (ENOENT), so taking the raw first hit breaks MCP
 *  registration. Hits are now ranked the way cmd.exe itself resolves them:
 *  PATH order first, PATHEXT order within each directory. When nothing
 *  carries a PATHEXT extension the old first-hit behavior stands. */
export function resolveClaudeCli(
    claude: string,
    where?: (name: string) => { stdout: string | null },
    pathext?: string,
): string {
    if (/[\\/]/.test(claude) || /\.[a-z]+$/i.test(claude)) return claude;
    const run = where ?? (process.platform === "win32" ? defaultWhereRunner : undefined);
    if (!run) return claude;
    try {
        const hits = (run(claude).stdout ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
        if (hits.length === 0) return claude;
        const exts = (pathext ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
            .split(";")
            .map((e) => e.trim().toLowerCase())
            .filter((e) => e.startsWith("."));
        const dirs = new Map<string, string[]>();
        for (const hit of hits) {
            const base = /[^\\/]+$/.exec(hit)?.[0] ?? hit;
            const dir = hit.slice(0, hit.length - base.length);
            const list = dirs.get(dir) ?? [];
            list.push(hit);
            dirs.set(dir, list);
        }
        for (const perDir of dirs.values()) {
            for (const ext of exts) {
                const hit = perDir.find((h) => h.toLowerCase().endsWith(ext));
                if (hit) return hit;
            }
        }
        return hits[0];
    } catch {
        return claude;
    }
}

function defaultWhereRunner(name: string): { stdout: string | null } {
    const r = spawnSync("where.exe", [name], { stdio: ["ignore", "pipe", "ignore"], timeout: 5000, encoding: "utf8", windowsHide: true });
    return { stdout: r.stdout ?? null };
}

// Ownership of the "bili" MCP registration is content-based, exactly like
// every other managed block here: only a node-run command whose script is our
// entry (basename match — dev checkouts and pnpm stores rename the package
// dir) counts as ours; anything else keeps the name and is never touched.
// install / remove / status / presence share this ONE judgment (#9988) — a
// foreign registration is never deleted nor reported as installed.
function claudeMcpEntryKind(entry: unknown): "absent" | "ours" | "legacy" | "foreign" {
    if (typeof entry !== "object" || entry === null) return "absent";
    const e = entry as { command?: unknown; args?: unknown };
    const isNodeCommand = typeof e.command === "string" && /node(?:\.(?:exe|cmd))?$/i.test(path.basename(e.command));
    const args = Array.isArray(e.args) ? e.args.filter((a): a is string => typeof a === "string") : [];
    if (isNodeCommand && args.some((a) => /dist[\\/]claude-mcp-entry\.(?:js|mjs)$/.test(a))) return "ours";
    if (isNodeCommand && args.some((a) => /dist[\\/]mcp\.(?:js|mjs)$/.test(a))) return "legacy";
    return "foreign";
}

function claudeMcpEntryOwned(entry: unknown): entry is { command?: unknown; args?: unknown; env?: unknown } {
    const kind = claudeMcpEntryKind(entry);
    return kind === "ours" || kind === "legacy";
}

// #1821: what to do about an existing "bili" MCP registration when installing.
// An unreadable .claude.json falls back to the legacy behavior (plain add; the
// CLI owns its own file errors).
function claudeMcpFaceAction(entryJs: string, stableOrigin: string):
    { kind: "current" } | { kind: "fresh" } | { kind: "replace"; reason: string } | { kind: "foreign" } {
    let data: Record<string, unknown>;
    try {
        data = readJson(claudeMcpJson());
    } catch {
        return { kind: "fresh" };
    }
    const servers = typeof data.mcpServers === "object" && data.mcpServers !== null ? (data.mcpServers as Record<string, unknown>) : {};
    const kind = claudeMcpEntryKind(servers.bili);
    if (kind === "absent") return { kind: "fresh" };
    if (kind === "foreign") return { kind: "foreign" };
    if (kind === "legacy") return { kind: "replace", reason: "migrated from dist/mcp.js" };
    const entry = servers.bili as { env?: unknown; args?: unknown };
    const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : [];
    const pin = typeof entry.env === "object" && entry.env !== null ? (entry.env as Record<string, unknown>).BILI_MCP_PROXY : undefined;
    if (pin === stableOrigin && args.includes(entryJs)) return { kind: "current" };
    return { kind: "replace", reason: "re-pinned" };
}

function claudeInstall(): string {
    if (process.env.BILI_NATIVE_CLAUDE === "0") {
        throw new Error("claude: install refused — BILI_NATIVE_CLAUDE=0 is set (clear it to install the native posture)");
    }
    const root = selfPackageRoot();
    const mcpEntryJs = path.join(root, "dist", "claude-mcp-entry.js");
    const bootstrapJs = path.join(root, "dist", "claude-native-bootstrap.js");
    const subagentHookJs = path.join(root, "dist", "claude-subagent-hook.js");
    requireDistFile(mcpEntryJs);
    requireDistFile(bootstrapJs);
    requireDistFile(subagentHookJs);

    // Managed block first: the static URL + bootstrap hook + compaction off.
    // #964/#1660: the baked URL uses the explicit override
    // (BILI_CLAUDE_NATIVE_PORT / claude.nativePort) when set — which also
    // makes every later hook launch strict-port — else the current zone
    // preference (sticky record > 18787 base). An explicit env-driven port
    // can no longer desync from the hook: both resolve through
    // resolveClaudeNativePort(), and the SessionStart hook's repin pass
    // rewrites the baked URL to the live origin anyway (#1660).
    const nativePort = resolveClaudeNativePort() ?? lanePreferredPort("claude");
    const file = claudeSettingsFile();
    const settings = readJson(file);
    // #1902: bare `node`, PATH-resolved by whichever client shell runs the hook.
    const hookCommand = portableHookCommand("node", [bootstrapJs]);
    // #5095 (D1-C): SubagentStart lane-token hook, same install lane.
    const subagentHookCommand = portableHookCommand("node", [path.join(root, "dist", "claude-subagent-hook.js")]);
    // Both variables are baked for the SAME origin; the Vertex one only exists
    // when the lane is configured for Vertex (claudeNativeVertexBaseUrl).
    const managedOrigin = claudeNativeOrigin();
    const existingBaseUrl = (settings.env as Record<string, unknown> | undefined)?.ANTHROPIC_BASE_URL;
    const vertexManagedBaseUrl = claudeNativeVertexBaseUrl(managedOrigin);
    const { data, notes } = applyClaudeManagedBlock(settings, {
        baseUrl: claudeNativeBaseUrlForOrigin(managedOrigin, claudeInstallUpstream(existingBaseUrl)),
        hookCommand,
        subagentHookCommand,
        ...(vertexManagedBaseUrl !== undefined ? { vertexBaseUrl: vertexManagedBaseUrl } : {}),
    });
    writeJson(file, data);

    // MCP face: pinned to the STABLE port the hook brings up — never
    // proxyOriginForInstall() (an ephemeral launcher proxy would go stale in
    // this static config). #1821: the entry now carries the mid-session
    // watchdog that respawns the lane proxy when it dies; pre-watchdog
    // installs registered plain dist/mcp.js and are swapped in place below so
    // an upgrade lands the self-heal without a manual reinstall dance.
    const stableOrigin = `http://127.0.0.1:${nativePort}`;
    const claude = resolveClaudeCli(process.env.CLAUDE?.trim() || "claude");
    const mcpAdd = ["mcp", "add", "bili", "--scope", "user", "-e", `BILI_MCP_PROXY=${stableOrigin}`, "--", process.execPath, mcpEntryJs];
    let mcpNote: string;
    try {
        const action = claudeMcpFaceAction(mcpEntryJs, stableOrigin);
        switch (action.kind) {
            case "current":
                mcpNote = `MCP face current (${claudeMcpJson()}, pinned ${stableOrigin})`;
                break;
            case "fresh":
                runClaudeCli(claude, mcpAdd);
                mcpNote = `MCP face -> ${claudeMcpJson()} (pinned ${stableOrigin})`;
                break;
            case "replace":
                runClaudeCli(claude, ["mcp", "remove", "bili", "--scope", "user"]);
                runClaudeCli(claude, mcpAdd);
                mcpNote = `MCP face -> ${claudeMcpJson()} (pinned ${stableOrigin}, ${action.reason})`;
                break;
            case "foreign":
                mcpNote = `MCP face left untouched (foreign bili server at ${claudeMcpJson()})`;
                break;
        }
    } catch (err) {
        const stderr = err instanceof Error && "stderr" in err ? String((err as { stderr?: Buffer | string }).stderr ?? "") : "";
        throw new Error(`claude: MCP registration failed (${stderr.trim() || (err instanceof Error ? err.message : String(err))}) — is the claude CLI on PATH? (the managed settings block at ${file} was written; rerun after fixing the CLI to complete the MCP face)`);
    }

    let cmdNote: string;
    const cmdFile = claudeAcpCacheCommandFile();
    try {
        fs.mkdirSync(path.dirname(cmdFile), { recursive: true });
        const existing = fs.existsSync(cmdFile) ? fs.readFileSync(cmdFile, "utf8") : undefined;
        if (existing === undefined || existing.trimEnd() === CLAUDE_ACP_CACHE_COMMAND.trimEnd()) {
            fs.writeFileSync(cmdFile, CLAUDE_ACP_CACHE_COMMAND);
            cmdNote = `written`;
        } else {
            cmdNote = `left untouched (foreign content)`;
        }
    } catch (err) {
        throw new Error(`claude: /acp-cache command write failed (${err instanceof Error ? err.message : String(err)}) — the managed settings block at ${file} and the MCP face were written; fix the permissions and rerun`);
    }
    return `claude: managed block -> ${file} (${notes.join("; ")}); /acp-cache command -> ${cmdFile} (${cmdNote}); ${mcpNote} — restart claude to activate. Note: routing claude through bili sets a custom ANTHROPIC_BASE_URL, which disables account-bound features (e.g. Remote Control /remote-control) while the proxy routes traffic — run plain claude without bili for sessions that need them (#4693)`;
}

function claudeRemove(): string {
    const parts: string[] = [];
    const file = claudeSettingsFile();
    const settings = readJson(file);
    const { data, removed } = stripClaudeManagedBlock(settings);
    if (removed.length > 0) {
        // Restore a pre-install DISABLE_AUTO_COMPACT when the backup holds
        // one (writeJson snapshotted the pristine file on first install).
        const bak = `${file}.bili-bak`;
        try {
            if (fs.existsSync(bak)) {
                const bakData = readJson(bak) as { env?: Record<string, unknown> };
                const bakDac = bakData.env?.DISABLE_AUTO_COMPACT;
                if (removed.includes("env.DISABLE_AUTO_COMPACT") && bakDac !== undefined) {
                    const env = ((data.env !== null && typeof data.env === "object" && !Array.isArray(data.env) ? data.env : {}) as Record<string, unknown>);
                    env.DISABLE_AUTO_COMPACT = bakDac;
                    data.env = env;
                }
            }
        } catch {
            // unreadable backup — the value is simply dropped
        }
        writeJson(file, data);
        parts.push(`managed block removed from ${file} (${removed.join(", ")})`);
    }
    const mcpData = readJson(claudeMcpJson()) as { mcpServers?: Record<string, unknown> };
    const mcpKind = claudeMcpEntryKind(isPlainMcpObject(mcpData.mcpServers) ? mcpData.mcpServers.bili : undefined);
    if (mcpKind === "ours" || mcpKind === "legacy") {
        const claude = resolveClaudeCli(process.env.CLAUDE?.trim() || "claude");
        try {
            runClaudeCli(claude, ["mcp", "remove", "bili", "--scope", "user"]);
            parts.push("MCP face removed");
        } catch (err) {
            throw new Error(`claude: MCP removal failed (${err instanceof Error ? err.message : String(err)})${parts.length > 0 ? ` — ${parts.join("; ")} succeeded first` : ""}`);
        }
    } else if (mcpKind === "foreign") {
        parts.push(`MCP face left untouched (foreign bili server at ${claudeMcpJson()})`);
    }
    const cmdFile = claudeAcpCacheCommandFile();
    try {
        if (fs.existsSync(cmdFile)) {
            const content = fs.readFileSync(cmdFile, "utf8");
            if (content.trimEnd() === CLAUDE_ACP_CACHE_COMMAND.trimEnd()) {
                fs.unlinkSync(cmdFile);
                parts.push("/acp-cache command removed");
            } else {
                parts.push(`/acp-cache command left untouched (${cmdFile} holds foreign content)`);
            }
        }
    } catch (err) {
        parts.push(`/acp-cache command removal skipped (${err instanceof Error ? err.message : String(err)})`);
    }
    return parts.length > 0 ? `claude: ${parts.join("; ")}` : `claude: not installed (${file} / ${claudeMcpJson()})`;
}

function claudeMcpInstalled(): boolean {
    const data = readJson(claudeMcpJson()) as { mcpServers?: Record<string, unknown> };
    return isPlainMcpObject(data.mcpServers) && claudeMcpEntryOwned(data.mcpServers.bili);
}

function claudeStatus(): string {
    let block = false;
    try {
        const data = readJson(claudeSettingsFile());
        block = isBiliClaudeBaseUrl((data.env as Record<string, unknown> | undefined)?.ANTHROPIC_BASE_URL);
    } catch {
        block = false;
    }
    const mcp = (() => {
        try {
            return claudeMcpInstalled();
        } catch {
            return false;
        }
    })();
    if (block && mcp) return "installed (managed settings block + MCP)";
    if (block) return "installed (managed settings block; MCP face missing — rerun install)";
    if (mcp) return "installed (MCP only — legacy companion posture; rerun install for the native block)";
    return "not installed";
}

// — codex ——————————————————————————————————————————————————————————————

function codexToml(): string {
    const raw = process.env.CODEX_HOME?.trim();
    if (raw && raw.length > 0) return path.join(raw, "config.toml");
    return homeFile(".codex/config.toml");
}

function codexBlock(): string {
    // #1660: no baked origin — the MCP shell discovers the live proxy at
    // startup (env > live instance file > 8787 user-zone default), so the
    // block never goes stale when the proxy's port drifts or the machine
    // reboots. BILI_MCP_PROXY in the user's environment still wins.
    return `\n[mcp_servers.bili]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(path.join(selfPackageRoot(), "dist", "mcp.js"))}]\n`;
}

function malformedCodexArgs(block: string): boolean {
    return /^[ \t]*args[ \t]*=[ \t]*["']/m.test(block);
}

/** Force every line ending in `text` to the convention `reference` already
 *  uses. The individual renderers (codexBlock, codexHookTable) emit `\n`, so
 *  without this a CRLF config — the norm on Windows — would come back with a
 *  mixed-ending bili block spliced into it. Follows the repo convention
 *  (src/kimi/toml-edit.ts:21, src/launcher.ts:2466): never convert the user's
 *  file, never mix endings into it. */
function normalizeCodexEol(text: string, reference: string): string {
    const lf = text.replace(/\r\n/g, "\n");
    return reference.includes("\r\n") ? lf.replace(/\n/g, "\r\n") : lf;
}

/** The model-route face of the codex lane (ticket 01). Distinct from the MCP
 *  face above and reported separately: `[mcp_servers.bili]` proves TOOLS,
 *  never that model traffic reaches bili. Ownership is content-based
 *  (codex-integration/route.ts) so a user- or CC-Switch-owned
 *  `openai_base_url` is never overwritten — a conflict is REPORTED instead. */
function codexRouteSync(
    text: string,
    file: string,
): {
    text: string;
    note: string;
    conflicted: boolean;
    record?: ReturnType<typeof readCodexRouteRecord>;
} {
    const recordPath = codexRouteRecordPath(file);
    const previous = readCodexRouteRecord(recordPath);
    const defaultHomeConfig = path.resolve(file).toLowerCase() === path.resolve(path.join(os.homedir(), ".codex", "config.toml")).toLowerCase();
    const ccSwitchMode = defaultHomeConfig ? detectCcSwitch().mode : "unknown";
    const plan = planCodexRoute(text, {
        origin: codexRouteOrigin(process.env),
        ownedValue: previous?.writtenValue,
        ownedRecord: previous,
        ccSwitchMode,
    });
    if (plan.action === "keep") return { text, note: `model route: ${plan.note}`, conflicted: false, record: previous };
    if (plan.action === "conflict") return { text, note: `model route: ${plan.note}`, conflicted: true, record: previous };
    const value = plan.value!;
    const route = value.slice(value.indexOf("/bili/") + "/bili/".length);
    const target = plan.target ?? { kind: "top-level" as const };
    const previousTarget = previous?.target ?? { kind: "top-level" as const };
    const targetMatches = previousTarget.kind === target.kind && (target.kind === "top-level" || (previousTarget.kind === "provider" && previousTarget.provider === target.provider));
    const previousValue = targetMatches ? (previous?.previousValue ?? null) : target.kind === "provider" ? (parseCodexToml(text).providers?.[target.provider]?.baseUrl ?? null) : (parseCodexToml(text).openaiBaseUrl ?? null);
    return {
        text: plan.text,
        note: `model route: ${plan.note}`,
        conflicted: false,
        record: { schemaVersion: 1, writtenValue: value, previousValue, upstream: route, target },
    };
}

/** The SessionStart-hook face of the codex lane (ticket 08). Codex reads
 *  `[[hooks.SessionStart]]` entries from config.toml and gates them behind
 *  `[features] hooks`; bili owns exactly one entry identified by its command
 *  (codex-integration/hooks.ts). A foreign hook table is REPORTED, never
 *  rewritten — same ownership rule as the model route. */
function codexHookSync(
    text: string,
    warn: (message: string) => void,
): { text: string; note: string; changed: boolean } {
    const root = selfPackageRoot();
    const hookScript = path.join(root, "dist", "codex", "bootstrap-hook.js");
    if (!fs.existsSync(hookScript)) {
        warn(`codex: hook script missing at ${hookScript} — skipping the SessionStart hook face (rebuild bili)`);
        return { text, note: "hook: skipped (dist/codex/bootstrap-hook.js missing)", changed: false };
    }
    const command = portableHookCommand("node", [hookScript]);
    const plan = planCodexHook(text, command);
    const shape = assertCodexConfigLoads(plan.text);
    if (shape !== undefined) {
        warn(`codex: ${shape} — SessionStart hook NOT written`);
        return { text, note: `hook: skipped (${shape})`, changed: false };
    }
    const featureNote = codexHooksEnabledNote(plan.text);
    if (featureNote !== "" && plan.action !== "keep")
        warn(`codex: SessionStart hook written, but hook execution is not enabled — ${featureNote}`);
    const note = featureNote === "" ? `hook: ${plan.note}` : `hook: ${plan.note} — ${featureNote}`;
    return { text: plan.text, note, changed: plan.action !== "keep" };
}

/** The ACP-skill face of the codex lane (ticket 08): `<CODEX_HOME>/skills/bili/
 *  SKILL.md`, Codex's own discovered-skill extension point. Reported as a
 *  THIRD face next to mcp/hook, because a skill changes what the model does,
 *  not whether traffic is compressed. */
function codexSkillSync(warn: (message: string) => void): { note: string; changed: boolean } {
    try {
        const result = installCodexSkill(process.env);
        if (result.state === "foreign") warn(`codex: ${result.note}`);
        return { note: `skill: ${result.note}`, changed: result.written };
    } catch (error) {
        // Fail-soft like every other face: an unwritable skills dir must not
        // take the mcp/route/hook faces down with it.
        const message = error instanceof Error ? error.message : String(error);
        warn(`codex: skill NOT installed (${message})`);
        return { note: `skill: NOT installed (${message})`, changed: false };
    }
}

/** Best-effort service hook for `bili plugin install|remove <agent>`.
 *
 *  "Installed" must mean USABLE: the MCP face only DISCOVERS a proxy
 *  (resolveProxyOrigin in src/mcp.ts) and never starts one, so an install that
 *  leaves no proxy running produces `bili proxy unreachable` on the first tool
 *  call. Registering the per-user service (Windows Task Scheduler task /
 *  Linux systemd user unit) closes that gap.
 *
 *  Deliberately FAIL-SOFT and never throwing: a host that cannot register a
 *  service (no systemd user bus, an unprivileged/container session, a policy
 *  that bans scheduled tasks) must still have a complete, working config — the
 *  caller degrades to a printed hint and the user starts the proxy by hand.
 *  That keeps this hook from turning a successful config install into a
 *  reported failure. */
async function serviceSync(action: "install" | "remove"): Promise<{ note: string; warning?: string; ok: boolean }> {
    try {
        const result = action === "install" ? await installProxyService() : await removeProxyService();
        if (result.ok)
            return {
                ok: true,
                note:
                    result.action === "already-installed"
                        ? "service: already registered"
                        : action === "install"
                            ? "service: registered for logon + started"
                            : "service: removed",
            };
        if (result.action === "already-absent") return { ok: false, note: "service: none registered" };
        if (result.action === "unsupported")
            return { ok: false, note: "service: not applicable", warning: `${result.message}; start the proxy yourself with \`bili start\`` };
        return { ok: false, note: "service: NOT registered", warning: `${result.message}; start the proxy yourself with \`bili start\`` };
    } catch (error) {
        return { ok: false, note: "service: NOT registered", warning: `service registration failed (${error instanceof Error ? error.message : String(error)}); start the proxy yourself with \`bili start\`` };
    }
}

/** `bili plugin install codex`: the config faces PLUS the service face.
 *  Kept as a wrapper so the synchronous config writers above stay synchronous
 *  (and unit-testable without a live scheduler/bus); the CLI layer awaits this
 *  one and prints a single line. */
export async function codexInstallWithService(): Promise<string> {
    const service = await serviceSync("install");
    // Read-only integration report (route ownership + proxy health + observed
    // Codex evidence). Fail-open: every probe failure reads as "no evidence".
    // Doubles as the native-faces gate: the service just registered
    // (systemd/schtasks starts it), or one is already listening — an
    // unreachable lane simply reads as "not resident" (review #3178).
    const report: CodexIntegrationReport = await inspectCodexIntegration();
    const base = codexInstall(service.ok || report.proxyHealthy);
    const head =
        service.warning !== undefined
            ? `${base}; ${service.note}\n  ! ${service.warning}`
            : `${base}; ${service.note}`;
    return `${head}\n  integration: ${report.state} (${report.detail})`;
}

/** `bili plugin remove codex`: config faces plus service teardown, so an
 *  uninstall does not leave a proxy running behind the user's back. */
export async function codexRemoveWithService(): Promise<string> {
    const base = codexRemove();
    // Nothing of ours on this machine: leave a service the user registered
    // standalone (`bili service install`) alone.
    if (base.startsWith("codex: not installed")) return base;
    const service = await serviceSync("remove");
    return service.warning !== undefined ? `${base}; ${service.note}\n  ! ${service.warning}` : `${base}; ${service.note}`;
}

export function codexInstall(nativeRouting: boolean): string {
    const file = codexToml();
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const warnings: string[] = [];
    const warn = (message: string): void => {
        warnings.push(message);
    };
    const existing = /^[ \t]*\[mcp_servers\.bili\][ \t]*(?:#.*)?$/m.exec(text);
    let next = text;
    let mcpNote: string;
    if (existing !== null) {
        // End the block at the next TABLE header line (optional indent + `[`),
        // matching codexRemove. A plain indexOf("\n[") misses an indented next
        // table and lets the block run to EOF, deleting everything after it.
        const after = text.slice(existing.index);
        const firstNewline = after.indexOf("\n");
        const nextTable = firstNewline < 0 ? -1 : after.slice(firstNewline + 1).search(/^[ \t]*\[/m);
        const blockEnd = nextTable >= 0 ? existing.index + firstNewline + 1 + nextTable : text.length;
        const block = text.slice(existing.index, blockEnd);
        const canonical = codexBlock().replace(/^\n/, "");
        if (block.trimEnd() === canonical.trimEnd()) {
            mcpNote = "mcp: already installed";
        } else {
            next = text.slice(0, existing.index) + canonical + text.slice(existing.index + block.length);
            mcpNote = `mcp: refreshed [mcp_servers.bili]${malformedCodexArgs(block) ? " (repaired args: was not an array)" : ""}`;
        }
    } else {
        next = text + (text.endsWith("\n") || text.length === 0 ? "" : "\n") + codexBlock();
        mcpNote = "mcp: installed [mcp_servers.bili]";
    }
    // Native routing (model route + SessionStart hook) is only safe when a
    // proxy is actually there to receive it. With no resident proxy — e.g.
    // macOS, where no service backend exists — writing the route would point
    // codex at a dead port, so keep the pre-#3178 MCP-only posture and say so.
    const route = nativeRouting
        ? codexRouteSync(next, file)
        : {
              text: next,
              note: "model route: skipped (no resident proxy — start one with `bili start`, then re-run install)",
              conflicted: false,
              record: undefined,
          };
    next = route.text;
    const hook = nativeRouting
        ? codexHookSync(next, warn)
        : { text: next, note: "hook: skipped (no resident proxy)", changed: false };
    next = hook.text;
    const skill = codexSkillSync(warn);
    // Single write exit: every renderer above emits "\n", so normalize once
    // against the file we started from. Without this a CRLF config (the norm on
    // Windows) came back with a mixed-ending bili block spliced in.
    const finalText = normalizeCodexEol(next, text);
    if (finalText === text && existing !== null && mcpNote === "mcp: already installed" && !hook.changed && !skill.changed) {
        return `codex: already installed (${file}) — ${mcpNote}; ${route.note}; ${hook.note}; ${skill.note}`;
    }
    writeConfigText(file, finalText);
    if (route.record !== undefined) {
        try {
            writeCodexRouteRecord(codexRouteRecordPath(file), route.record);
        } catch (error) {
            warn(`codex: route ownership record NOT written (${error instanceof Error ? error.message : String(error)}) — re-run install once the directory is writable`);
        }
    }
    const conflictNote = route.conflicted ? " (NOT routed — see note)" : "";
    const detail = `${mcpNote}; ${route.note}${conflictNote}; ${hook.note}; ${skill.note}`;
    const tail = warnings.length > 0 ? `\n${warnings.map((w) => `  ! ${w}`).join("\n")}` : "";
    if (mcpNote.startsWith("mcp: refreshed")) return `codex: refreshed [mcp_servers.bili] -> ${file} — ${detail}${tail}`;
    if (mcpNote.startsWith("mcp: installed")) return `codex: installed -> ${file} — ${detail}${tail}`;
    return `codex: refreshed -> ${file} — ${detail}${tail}`;
}

export function codexRemove(): string {
    const file = codexToml();
    const skill = removeCodexSkill(process.env);
    if (!fs.existsSync(file)) {
        // The config is gone but the ownership sidecar may survive: clean it
        // so a later install does not read a stale record. Fail-soft like the
        // other record sites — a surviving sidecar is recoverable (install
        // rewrites it), so a failed removal must not break the remove itself.
        let recordNote = "";
        try {
            removeCodexRouteRecord(codexRouteRecordPath(file));
        } catch (error) {
            recordNote = `; route record: NOT removed (${error instanceof Error ? error.message : String(error)})`;
        }
        return `codex: not installed (${file}) — skill: ${skill.note}${recordNote}`;
    }
    const text = fs.readFileSync(file, "utf8");
    const routeRecordPath = codexRouteRecordPath(file);
    const routeRecord = readCodexRouteRecord(routeRecordPath);
    const restoredRoute = restoreCodexRoute(text, routeRecord);
    const hook = stripCodexHook(restoredRoute.text);
    const stripped = hook.text;
    const start = (() => {
        const m = /^[ \t]*\[mcp_servers\.bili\][ \t]*(?:#.*)?$/m.exec(stripped);
        return m === null ? -1 : m.index;
    })();
    const faces = [hook.removed ? "hook removed" : "no hook", `skill: ${skill.removed ? "removed" : skill.note}`];
    if (start < 0) {
        if (stripped === text) return `codex: not installed (${file}) — ${faces.join("; ")}`;
        writeConfigText(file, stripped);
        try {
            removeCodexRouteRecord(routeRecordPath);
        } catch (error) {
            faces.push(`route record: NOT removed (${error instanceof Error ? error.message : String(error)})`);
        }
        return `codex: model route restored from ${file} (no MCP block present) — ${faces.join("; ")}`;
    }
    const lineStart = stripped.lastIndexOf("\n", start - 1) + 1;
    const after = stripped.slice(start);
    const firstNewline = after.indexOf("\n");
    const nextTable = firstNewline < 0 ? -1 : after.slice(firstNewline + 1).search(/^[ \t]*\[/m);
    const end = nextTable >= 0 ? start + firstNewline + 1 + nextTable : stripped.length;
    const cleaned = (stripped.slice(0, lineStart).replace(/\n+$/, "\n") + stripped.slice(end)).replace(/^\n+/, "");
    writeConfigText(file, cleaned);
    try {
        removeCodexRouteRecord(routeRecordPath);
    } catch (error) {
        faces.push(`route record: NOT removed (${error instanceof Error ? error.message : String(error)})`);
    }
    return `codex: removed from ${file} — ${faces.join("; ")}`;
}

function codexStatus(): string {
    const file = codexToml();
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const mcp = /^[ \t]*\[mcp_servers\.bili\][ \t]*(?:#.*)?$/m.test(text);
    const owned = readCodexRouteRecord(codexRouteRecordPath(file));
    const route = readCodexRoute(text, owned);
    const routeText = route.conflict !== undefined ? `route blocked (${route.conflict.kind})` : route.routed ? (route.value === desiredCodexRoute(text, codexRouteOrigin(process.env)) ? "route installed" : `route drifted (${route.value})`) : "route not installed";
    const hookInstalled = findBiliCodexHook(text) !== undefined;
    const hookText = hookInstalled ? (codexHooksEnabledNote(text) === "" ? "hook installed" : `hook installed but disabled (${codexHooksEnabledNote(text)})`) : "hook not installed";
    const skillState = codexSkillStatus(process.env);
    const skillText = skillState === "installed" ? "skill installed" : skillState === "outdated" ? "skill outdated (rerun install)" : skillState === "foreign" ? "skill not ours (left untouched)" : "skill not installed";
    if (!mcp && !route.routed && !hookInstalled && skillState !== "installed") return "not installed";
    const serviceRegistered = fs.existsSync(defaultServiceRecordPath());
    return `${mcp ? "mcp installed" : "mcp missing"}; ${routeText}; ${hookText}; ${skillText}; service ${serviceRegistered ? "registered" : "none"}`;
}

// — opencode ————————————————————————————————————————————————————————————

// #927: OpenCode reads BOTH `plugin` (1.x canonical) and `plugins` (2.x
// canonical): 2.x merges the two arrays, while 1.x hard-errors on `plugins`
// (ConfigInvalidError: unrecognized_keys). Dual-writing is off the table —
// pick ONE effective key by host major version. A failed version probe falls
// back to major 1, whose key (`plugin`) 2.x still honors as a legacy alias,
// so degradation can never write a dead config line.
export function pickPluginKey(major: number): "plugin" | "plugins" {
    return major >= 2 ? "plugins" : "plugin";
}

const PLUGIN_KEYS = ["plugin", "plugins"] as const;

const ocMajorCache = new Map<string, number>();

/** Host major version via `<command> --version` (probe failure → 1). Same
 *  contract as the launcher's probe; honors the BILI_CLIENT_BIN override. */
export function detectOpencodeMajor(): number {
    const command = process.env.BILI_CLIENT_BIN?.trim() || "opencode";
    const hit = ocMajorCache.get(command);
    if (hit !== undefined) return hit;
    let major = 1;
    try {
        // Windows: npm global shims are .cmd/.bat — execFileSync cannot spawn
        // those directly (EINVAL), so route through the shell with explicit
        // quoting. Plain exes and POSIX shebang scripts go straight through.
        const viaShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
        const out = viaShell
            ? execFileSync(`"${command}" --version`, { shell: true, timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
            : execFileSync(command, ["--version"], { timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        const m = /(\d+)\s*\./.exec(out);
        if (m) major = parseInt(m[1], 10);
    } catch {}
    ocMajorCache.set(command, major);
    return major;
}

function pluginEntries(data: Record<string, unknown>, key: string): string[] {
    const v = data[key];
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
    if (v !== null && typeof v === "object") return Object.keys(v as Record<string, unknown>);
    return [];
}

// #927: write target = explicit OPENCODE_CONFIG override, else the
// highest-precedence file ALREADY PRESENT in the config dir (opencode merges
// config.json -> opencode.json -> opencode.jsonc, later wins), else create
// opencode.json. Never spawn a second file next to an existing config — that
// splits one logical config across files (#927).
function opencodeTargetFile(): string {
    const raw = process.env.OPENCODE_CONFIG?.trim();
    if (raw && raw.length > 0) return raw;
    const xdg = process.env.XDG_CONFIG_HOME?.trim();
    const dir = xdg && xdg.length > 0 ? path.join(xdg, "opencode") : path.join(os.homedir(), ".config", "opencode");
    for (const name of ["opencode.jsonc", "opencode.json", "config.json"]) {
        const p = path.join(dir, name);
        if (fs.existsSync(p)) return p;
    }
    return path.join(dir, "opencode.json");
}

// #820 native mode: OpenCode 2.x rejects bare FILE paths in `plugin` — the
// entry must be a DIRECTORY whose index.js is the entrypoint (#754 probe). The
// wrapper directory lives next to the config so it survives config moves.
function opencodePluginDir(configFile: string): string {
    return path.join(path.dirname(configFile), "plugins", "billion-context");
}

// #809/N4: opencode.json may carry a non-object `mcp` (e.g. a bare string);
// `"bili" in <non-object>` throws TypeError. Guard so install/remove/status
// degrade gracefully instead of crashing (a crashing remove leaves no cleanup).
function isPlainMcpObject(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

function readOriginalText(file: string): string {
    try {
        return fs.readFileSync(file, "utf8");
    } catch (err) {
        if ((err as { code?: string }).code === "ENOENT") return "";
        throw err;
    }
}

// JSONC-tolerant parse: the target may be an opencode.jsonc carrying comments
// (and trailing commas) — strict JSON.parse would refuse it outright, and a
// stringify round-trip would wash the comments away on write-back. Tolerance
// is bounded: ANY diagnostic beyond comments/trailing commas means the file
// is broken, and a broken config is never overwritten (§7.3).
function parseOpencodeConfig(text: string, file: string): Record<string, unknown> {
    const errors: ParseError[] = [];
    const parsed = jsoncParse(text, errors, { allowTrailingComma: true });
    if (errors.length > 0 || parsed === undefined) {
        const first = errors[0];
        const detail = first ? ` (offset ${first.offset})` : "";
        throw new Error(`${file}: not valid JSON${detail} — fix it or restore ${path.basename(file)}.bili-bak first; refusing to overwrite`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(`${file}: expected a JSON object at top level, refusing to overwrite`);
    }
    return parsed as Record<string, unknown>;
}

function loadOpencodeConfig(file: string): { original: string; data: Record<string, unknown> } {
    const original = readOriginalText(file);
    return { original, data: original === "" ? {} : parseOpencodeConfig(original, file) };
}

// Write back preserving everything bili did not touch: a missing or plain-JSON
// target is serialized whole (the historical behavior); a JSONC target gets
// surgical top-level-key edits so comments and formatting elsewhere survive
// byte-for-byte (#927). A no-op run (nothing touched) leaves the file alone.
function writeOpencodeConfig(file: string, original: string, data: Record<string, unknown>, touched: ReadonlySet<string>): void {
    if (touched.size === 0) return;
    if (original === "") {
        writeConfigText(file, JSON.stringify(data, null, 2) + "\n");
        return;
    }
    let strict = false;
    try {
        JSON.parse(original);
        strict = true;
    } catch {}
    if (strict) {
        writeConfigText(file, JSON.stringify(data, null, 2) + "\n");
        return;
    }
    let text = original;
    for (const key of touched) {
        text = applyEdits(text, jsoncModify(text, [key], data[key], { formattingOptions: { tabSize: 2, insertSpaces: true } }));
    }
    writeConfigText(file, text);
}

// Legacy opencode-acp plugin entries — both config shapes v1 accepts:
//   array:  "opencode-acp" | "npm:opencode-acp" | "<path>/opencode-acp[/index.js]" | "opencode-acp@<ver>"
//   object: { "opencode-acp": "stable", ... }
// The in-process extension and the native plugin are two compression owners —
// keeping both armed means double compression / ref-space fights (#918).
// #927: strip from BOTH key spellings — a 2.x host may carry acp entries under
// `plugins`, an older v1 install under `plugin`.
function isLegacyOpencodeAcpEntry(entry: string): boolean {
    if (entry === "opencode-acp" || entry.startsWith("opencode-acp@")) return true;
    if (entry.startsWith("npm:")) {
        const rest = entry.slice(4);
        return rest === "opencode-acp" || rest.startsWith("opencode-acp@");
    }
    const normalized = entry.replace(/\\/g, "/");
    const segments = normalized.split("/").filter((s) => s.length > 0);
    // Any path segment naming the package identifies an acp install — covers
    // dir specs, <dir>/index.js, and deeper entry paths like dist/index.js.
    return segments.some((s) => s === "opencode-acp" || s.startsWith("opencode-acp@"));
}

function stripLegacyOpencodeAcp(data: Record<string, unknown>, notes: string[], touched: Set<string>): void {
    const removed: string[] = [];
    for (const key of PLUGIN_KEYS) {
        const v = data[key];
        let dropped = 0;
        if (Array.isArray(v)) {
            const survivors: unknown[] = [];
            for (const entry of v) {
                if (typeof entry === "string" && isLegacyOpencodeAcpEntry(entry)) {
                    removed.push(entry);
                    dropped++;
                    continue;
                }
                survivors.push(entry);
            }
            if (dropped > 0) {
                if (survivors.length === 0) delete data[key];
                else data[key] = survivors;
                touched.add(key);
            }
        } else if (v !== null && typeof v === "object") {
            const map = v as Record<string, unknown>;
            for (const k of Object.keys(map)) {
                if (isLegacyOpencodeAcpEntry(k)) {
                    delete map[k];
                    removed.push(k);
                    dropped++;
                }
            }
            if (dropped > 0) {
                if (Object.keys(map).length === 0) delete data[key];
                touched.add(key);
            }
        }
    }
    if (removed.length > 0) {
        notes.push(`replaced opencode-acp plugin entries (${removed.join(", ")}) — single compression owner; restore from the .bili-bak backup if that was intended`);
        notes.push("also check <project>/.opencode/opencode.json — a LOCAL-scope opencode-acp install (opencode plugin opencode-acp) lives there, not in this global config");
    }
}

// #925: how THIS bili was installed decides which plugin entry install can
// publish. An npm-form install (package root under node_modules — npm/pnpm/
// yarn, both path-separator styles) CAN ship its entry through package.json
// exports["./server"] as the bare package name (host-managed install +
// upgrade, portable config) — but ONLY on OpenCode 1.x hosts. On 2.x hosts
// the bare name resolves to the package MAIN field on some platforms
// (Windows: dist/index.js — the CLI, no default export → LoadError, #3976),
// so every 2.x install writes the local shim dir instead. Any non-npm form
// (git checkout / dev build) has no published entry — local shim dir too.
export function isNpmInstallForm(root: string): boolean {
    return /(^|[/\\])node_modules[/\\]/.test(root);
}

export const OPENCODE_NPM_ENTRY = "billion-context";

// #NNNN: a pinned npm-spec entry (`billion-context@<spec>`) written by
// `bili plugin install opencode <spec>` — same resolution class as the bare
// name (host npm slot `npm/billion-context@<spec>`), just version-pinned.
const OPENCODE_PIN_RE = /^billion-context@[\w.+-]+$/;

const DEV_FORM_NOTE = "dev form: machine-local shim, not portable across machines — an npm install writes the bare package name instead";

const V2_NPM_SHIM_NOTE = "OpenCode 2.x host: machine-local shim dir instead of the bare package name — 2.x loads bare names via the package main field, which is not the plugin (#3976)";

// #925: pick + apply the plugin entry for this install form. Replaces any
// existing entry of either form (single owner), returns note(s). #927: the
// entry lands in the host's effective key (`plugin` on OpenCode 1.x,
// `plugins` on 2.x) — pass `key`; default keeps the v1 spelling for callers
// and tests that predate the probe.
// #1002: everything here operates on the RAW value — foreign entries (object
// specs like {package, options}, plugin maps with per-key options, odd
// scalars) are preserved verbatim in form and position. A strings-only
// projection must never be written back, and "plugin present" must mean
// the key was left untouched (no rewrite of the surrounding file either).
// #3976: the ENTRY FORM is decided by install form AND host major version —
// the `plugins` key is written only for 2.x hosts (#927 pickPluginKey), so
// key === "plugins" is the 2.x gate: every 2.x install (npm or dev form)
// writes the shim dir, because a bare package name resolves to the package
// main field (dist/index.js — the CLI, no default export) on 2.x hosts such
// as Windows and loads no plugin at all. 1.x keeps the portable bare name
// for npm-form installs; dev form always shims (no published entry).
export function applyOpencodePluginEntry(args: { data: Record<string, unknown>; root: string; shimDir: string; agentJs: string; key?: "plugin" | "plugins"; touched?: Set<string>; entryOverride?: string; forceShim?: boolean }): string[] {
    const { data, root, shimDir, agentJs } = args;
    const key = args.key ?? "plugin";
    const touched = args.touched ?? new Set<string>();
    // #NNNN: an explicit spec (pinned npm entry, or a git pin via forceShim)
    // takes precedence over the default form and owns the WHOLE bili entry
    // set — other pins included — so a spec change REPLACES instead of
    // duplicating. Default installs claim only their own forms (bare name +
    // shim) and never silently rewrite a user's manual pin (§7.3).
    const pinned = args.entryOverride !== undefined;
    const wideOurs = pinned || args.forceShim === true;
    const ours = [OPENCODE_NPM_ENTRY, shimDir];
    const npmForm = isNpmInstallForm(root);
    const useShim = !pinned && (args.forceShim === true || !npmForm || key === "plugins");
    const entry = pinned ? args.entryOverride! : useShim ? shimDir : OPENCODE_NPM_ENTRY;
    const isOurs = (x: unknown): boolean =>
        typeof x === "string" && (ours.includes(x) || (wideOurs && OPENCODE_PIN_RE.test(x)));
    const raw = data[key];
    const oursIn = (): string[] => {
        if (Array.isArray(raw)) return raw.filter((x): x is string => isOurs(x));
        if (raw !== null && typeof raw === "object") return Object.keys(raw as Record<string, unknown>).filter((k) => isOurs(k));
        return [];
    };
    const replaced = oursIn();
    // #NNNN single-owner guard: a PINNED entry (written by a spec install or
    // hand-pinned by the user) already owns this lane. A default install must
    // not stack the bare/shim entry next to it — two bili plugins loading at
    // once = two compression owners in one host. Leave the key untouched.
    const pinIn = ((): string[] => {
        if (Array.isArray(raw)) return raw.filter((x): x is string => OPENCODE_PIN_RE.test(x));
        if (raw !== null && typeof raw === "object") return Object.keys(raw as Record<string, unknown>).filter((k) => OPENCODE_PIN_RE.test(k));
        return [];
    })();
    if (!wideOurs && pinIn.length > 0) {
        return [`${key} present (pinned ${pinIn.join(", ")}) — left in place; reinstall with a spec to change the version`];
    }
    if (!useShim && replaced.includes(shimDir)) fs.rmSync(shimDir, { recursive: true, force: true });
    if (useShim) {
        fs.mkdirSync(shimDir, { recursive: true });
        // Rewrite whenever the content drifts from THIS root (a reinstall to
        // a new path must heal a stale shim even when the config entry is
        // already present and left untouched below).
        const idx = path.join(shimDir, "index.js");
        const want = `export { default } from ${JSON.stringify(agentJs)};\n`;
        if (!fs.existsSync(idx) || fs.readFileSync(idx, "utf8") !== want) fs.writeFileSync(idx, want);
    }
    // Exactly our one entry, already the right form — nothing to migrate:
    // leave the key (and the file) untouched.
    if (replaced.length === 1 && replaced[0] === entry) return [`${key} present`];
    if (Array.isArray(raw)) {
        data[key] = [...raw.filter((x) => !isOurs(x)), entry];
    } else if (raw !== null && typeof raw === "object") {
        const map = raw as Record<string, unknown>;
        for (const k of Object.keys(map)) if (isOurs(k)) delete map[k];
        map[entry] = true;
        data[key] = map;
    } else {
        data[key] = [entry];
    }
    touched.add(key);
    if (!useShim) {
        const formNote = pinned
            ? " (pinned npm spec — resolves through the pre-seeded host cache slot; reinstall without a spec to go back to host-managed upgrades)"
            : "";
        if (replaced.length === 0) return [`${key} -> ${entry}${formNote}`];
        return [`${key} -> ${entry}${formNote} (replaced ${replaced.join(", ")})`];
    }
    const note = args.forceShim === true
        ? "git pin: machine-local copy under the bili cache (lane-copies) — deleting that dir breaks the shim, same as deleting a checkout"
        : npmForm ? V2_NPM_SHIM_NOTE : DEV_FORM_NOTE;
    if (replaced.length === 0) return [`${key} -> ${shimDir}`, note];
    return [`${key} -> ${shimDir} (replaced ${replaced.join(", ")})`, note];
}

// #6816: OpenCode 2.x ships a built-in Claude Agent provider (claude-agent/*)
// that drives a local Claude Code binary and makes NO HTTP request from
// OpenCode — the plugin's HTTP-hook routing never sees its traffic, so the
// provider silently runs uncompressed while `bili doctor` stays green. The
// fix routes it by pointing it at the proxy in the host config (the
// reporter's verified workaround), pinned to the LIVE lane port — the port
// drifts (#5127/#5129), so it is resolved per install, never hardcoded.
const OPENCODE_CLAUDE_AGENT_PROVIDER = "claude-agent";

/** #6816: the proxy origin a claude-agent baseURL must point at. */
export function opencodeClaudeAgentBaseUrl(): string {
    return `http://127.0.0.1:${lanePreferredPort("opencode")}/bili/https://api.anthropic.com`;
}

/** #6816: the claude-agent baseURL currently in the opencode config, if any.
 *  Fail-open: an unreadable or malformed config reads as "not configured"
 *  (the install path refuses to overwrite such a file anyway, §7.3). */
export function inspectOpencodeClaudeAgent(): { file: string; baseUrl: string | undefined } {
    const file = opencodeTargetFile();
    let baseUrl: string | undefined;
    try {
        const { data } = loadOpencodeConfig(file);
        const providers = data.providers;
        if (isPlainMcpObject(providers)) {
            const entry = providers[OPENCODE_CLAUDE_AGENT_PROVIDER];
            if (isPlainMcpObject(entry)) {
                const settings = entry.settings;
                if (isPlainMcpObject(settings) && typeof settings.baseURL === "string") baseUrl = settings.baseURL;
            }
        }
    } catch {
        baseUrl = undefined;
    }
    return { file, baseUrl };
}

// #6816: route the built-in Claude Agent provider at the live lane port.
// Merge-preserving: foreign providers and existing claude-agent settings
// survive; a foreign baseURL is the user's explicit choice and is never
// clobbered (§7.3). 1.x hosts have no such provider — skip there.
function applyOpencodeClaudeAgentEntry(data: Record<string, unknown>, touched: Set<string>, notes: string[]): void {
    if (detectOpencodeMajor() < 2) {
        notes.push("claude-agent baseURL skipped (OpenCode 1.x has no built-in Claude Agent provider)");
        return;
    }
    const url = opencodeClaudeAgentBaseUrl();
    const providers = data.providers;
    if (providers !== undefined && !isPlainMcpObject(providers)) {
        notes.push('claude-agent baseURL skipped ("providers" is not an object)');
        return;
    }
    const existing = isPlainMcpObject(providers) ? providers[OPENCODE_CLAUDE_AGENT_PROVIDER] : undefined;
    if (existing !== undefined && !isPlainMcpObject(existing)) {
        notes.push('claude-agent baseURL skipped ("providers.claude-agent" is not an object)');
        return;
    }
    const settings = isPlainMcpObject(existing) ? existing.settings : undefined;
    if (settings !== undefined && !isPlainMcpObject(settings)) {
        notes.push('claude-agent baseURL skipped ("providers.claude-agent.settings" is not an object)');
        return;
    }
    const current = isPlainMcpObject(settings) ? settings.baseURL : undefined;
    if (typeof current === "string" && !isBiliClaudeBaseUrl(current)) {
        notes.push(`claude-agent baseURL untouched (foreign: ${current})`);
        return;
    }
    if (current === url) {
        notes.push("claude-agent baseURL present");
        return;
    }
    const nextProviders = isPlainMcpObject(providers) ? providers : {};
    const nextEntry = isPlainMcpObject(existing) ? existing : {};
    const nextSettings = isPlainMcpObject(settings) ? settings : {};
    nextSettings.baseURL = url;
    nextEntry.settings = nextSettings;
    nextProviders[OPENCODE_CLAUDE_AGENT_PROVIDER] = nextEntry;
    data.providers = nextProviders;
    touched.add("providers");
    notes.push(current === undefined ? `claude-agent baseURL -> ${url}` : `claude-agent baseURL re-pinned ${current} -> ${url}`);
}

// #6816: take back only a baseURL we could have written — a foreign one is
// the user's and stays. Prune the emptied parents so remove leaves no husk.
function removeOpencodeClaudeAgentEntry(data: Record<string, unknown>, touched: Set<string>, notes: string[]): void {
    const providers = data.providers;
    if (!isPlainMcpObject(providers)) return;
    const entry = providers[OPENCODE_CLAUDE_AGENT_PROVIDER];
    if (!isPlainMcpObject(entry)) return;
    const settings = entry.settings;
    if (!isPlainMcpObject(settings)) return;
    const current = settings.baseURL;
    if (typeof current !== "string" || !isBiliClaudeBaseUrl(current)) return;
    delete settings.baseURL;
    if (Object.keys(settings).length === 0) delete entry.settings;
    if (Object.keys(entry).length === 0) delete providers[OPENCODE_CLAUDE_AGENT_PROVIDER];
    if (Object.keys(providers).length === 0) delete data.providers;
    touched.add("providers");
    notes.push("claude-agent baseURL removed");
}

function opencodeInstall(withMcp = false, spec?: LaneInstallSpec): string {
    const file = opencodeTargetFile();
    const { original, data } = loadOpencodeConfig(file);
    const notes: string[] = [];
    const touched = new Set<string>();

    // #926: the native plugin below registers the bili tools itself (auto
    // session-bound), so opencode gets NO mcp.bili by default — a frozen
    // BILI_MCP_PROXY there goes stale the moment the plugin's
    // ephemeral-port proxy restarts. Default heals any entry an older
    // install froze in. --with-mcp opts in; the entry then carries no origin
    // pin (dist/mcp.js discovers the live proxy via the instance file at
    // call time) unless BILI_MCP_PROXY is set for this install.
    if (!withMcp) {
        const rawMcp = data.mcp;
        if (isPlainMcpObject(rawMcp) && "bili" in rawMcp) {
            delete rawMcp.bili;
            if (Object.keys(rawMcp).length === 0) delete data.mcp;
            touched.add("mcp");
            notes.push("mcp.bili removed (stale second tool face — the native plugin provides the bili tools; install with --with-mcp to keep an MCP face)");
        } else {
            notes.push("mcp.bili not written (the native plugin provides the bili tools; --with-mcp adds an MCP face)");
        }
    } else {
        try {
            const mcpJs = path.join(selfPackageRoot(), "dist", "mcp.js");
            requireDistFile(mcpJs);
            const rawMcp = data.mcp;
            if (rawMcp != null && !isPlainMcpObject(rawMcp)) {
                notes.push('mcp.bili skipped ("mcp" is not an object)');
            } else {
                const mcp = (rawMcp as Record<string, unknown> | undefined) ?? {};
                const explicit = process.env.BILI_MCP_PROXY?.trim();
                const bili = mcp.bili;
                if (bili !== null && typeof bili === "object" && !Array.isArray(bili)) {
                    const env = (bili as Record<string, unknown>).environment;
                    const envObj = env !== null && typeof env === "object" && !Array.isArray(env) ? (env as Record<string, unknown>) : undefined;
                    if (envObj?.BILI_MCP_PROXY !== undefined && explicit === undefined) {
                        delete envObj.BILI_MCP_PROXY;
                        if (Object.keys(envObj).length === 0) delete (bili as Record<string, unknown>).environment;
                        touched.add("mcp");
                        notes.push("mcp.bili present (stale BILI_MCP_PROXY pin removed — live discovery takes over)");
                    } else {
                        notes.push("mcp.bili present");
                    }
                } else {
                    const entry: Record<string, unknown> = { type: "local", command: [process.execPath, mcpJs], enabled: true };
                    if (explicit !== undefined) entry.environment = { BILI_MCP_PROXY: explicit };
                    mcp.bili = entry;
                    data.mcp = mcp;
                    touched.add("mcp");
                    notes.push(explicit !== undefined ? `mcp.bili written (BILI_MCP_PROXY=${explicit})` : "mcp.bili written (no origin pin — live discovery via instance file)");
                }
            }
        } catch (err) {
            notes.push(`mcp.bili skipped (${err instanceof Error ? err.message : String(err)})`);
        }
    }

    // Native plugin (#820/#925/#3976): self-spawned proxy + http.request URL
    // rewrite. Entry form: OpenCode 1.x + npm install → bare package name
    // (host-managed, portable); every 2.x install and any dev-form install →
    // local shim dir (bare names do not load under 2.x hosts, #3976).
    const root = selfPackageRoot();
    let agentJs = path.join(root, "dist", "agent", "opencode-native.js");
    let entryOverride: string | undefined;
    let forceShim = false;
    if (spec?.kind === "version") {
        // Pinned npm spec: entry `billion-context@<value>` resolves through
        // the host cache slot `npm/billion-context@<value>` which the CLI
        // pre-seeds — no network hop at host startup, version fixed.
        entryOverride = `billion-context@${spec.value}`;
    } else if (spec?.kind === "git") {
        // Git pin: the host loads the built lane copy directly via the shim
        // (same mechanism as a checkout install).
        agentJs = path.join(spec.root, "dist", "agent", "opencode-native.js");
        requireDistFile(agentJs);
        forceShim = true;
    }
    requireDistFile(agentJs);
    // Single compression owner FIRST: drop any opencode-acp entry before
    // adding ours, so both never load armed in one host (#918). The write
    // below snapshots the original config to .bili-bak (first write only).
    stripLegacyOpencodeAcp(data, notes, touched);
    // #927 entry key for this host + #925 entry form for this install form.
    notes.push(...applyOpencodePluginEntry({ data, root, shimDir: opencodePluginDir(file), agentJs, key: pickPluginKey(detectOpencodeMajor()), touched, entryOverride, forceShim }));

    // Single compression owner: with the native plugin installed, ACP owns
    // compression — disable host auto-compaction (merge-preserving; the key is
    // ignored on OpenCode 1.x). Restored from the pre-install backup on
    // remove. #927: skip when the target already says auto:false — the user
    // wrote it themselves, so one file carries the fact exactly once.
    const curCompaction = data.compaction;
    const curObj = curCompaction !== null && typeof curCompaction === "object" && !Array.isArray(curCompaction) ? curCompaction as Record<string, unknown> : undefined;
    if (curObj?.auto === false) {
        notes.push("compaction.auto already disabled");
    } else {
        data.compaction = { ...(curObj ?? {}), auto: false };
        touched.add("compaction");
        notes.push("compaction.auto set to false");
    }

    // #6816: the built-in Claude Agent provider bypasses HTTP-hook routing —
    // point it at the proxy (live lane port) or leave a foreign baseURL alone.
    applyOpencodeClaudeAgentEntry(data, touched, notes);

    writeOpencodeConfig(file, original, data, touched);
    return `opencode: installed -> ${file} (${notes.join("; ")})`;
}

function opencodeRemove(): string {
    const file = opencodeTargetFile();
    const { original, data } = loadOpencodeConfig(file);
    const notes: string[] = [];
    const touched = new Set<string>();

    const mcp = data.mcp;
    if (isPlainMcpObject(mcp) && "bili" in mcp) {
        delete mcp.bili;
        if (Object.keys(mcp).length === 0) delete data.mcp;
        touched.add("mcp");
        notes.push("mcp.bili removed");
    }

    // #927: clean our entry out of whichever key spelling carries it; the
    // entry may be either form (#925) — bare npm name or shim dir. #1002:
    // the key dies only when NOTHING raw survives — foreign object entries
    // and map-form options are preserved verbatim, never collapsed.
    const dir = opencodePluginDir(file);
    const removed: string[] = [];
    for (const key of PLUGIN_KEYS) {
        const v = data[key];
        const hit = (x: string): boolean => x === OPENCODE_NPM_ENTRY || x === dir || OPENCODE_PIN_RE.test(x);
        if (Array.isArray(v)) {
            const survivors = v.filter((x) => !(typeof x === "string" && hit(x)));
            if (survivors.length === v.length) continue;
            for (const x of v) if (typeof x === "string" && hit(x)) removed.push(x);
            if (survivors.length === 0) delete data[key];
            else data[key] = survivors;
            touched.add(key);
        } else if (v !== null && typeof v === "object") {
            const map = v as Record<string, unknown>;
            const hits = Object.keys(map).filter(hit);
            if (hits.length === 0) continue;
            for (const k of hits) {
                delete map[k];
                removed.push(k);
            }
            if (Object.keys(map).length === 0) delete data[key];
            else data[key] = map;
            touched.add(key);
        }
    }
    if (removed.length > 0) {
        if (removed.includes(dir)) fs.rmSync(dir, { recursive: true, force: true });
        notes.push(`plugin removed (${removed.join(", ")})`);
    }

    // #6816: take back only a bili baseURL — a foreign one is the user's.
    removeOpencodeClaudeAgentEntry(data, touched, notes);

    if (notes.length > 0) {
        const cur = data.compaction as Record<string, unknown> | undefined;
        if (cur && cur.auto === false) {
            const bak = `${file}.bili-bak`;
            if (fs.existsSync(bak)) {
                try {
                    const bakData = loadOpencodeConfig(bak).data;
                    if (bakData.compaction === undefined) delete data.compaction;
                    else data.compaction = bakData.compaction;
                    touched.add("compaction");
                    notes.push("compaction restored from backup");
                } catch {
                    // unreadable backup — leave current settings untouched
                }
            } else if (Object.keys(cur).length === 1) {
                // no pre-install config existed, so our {auto:false} is the entire
                // key — dropping it restores the pre-install state exactly; with
                // extra keys present we can't tell user edits apart, so leave them
                delete data.compaction;
                touched.add("compaction");
                notes.push("compaction removed (no prior config)");
            }
        }
    }

    writeOpencodeConfig(file, original, data, touched);
    return notes.length > 0 ? `opencode: removed from ${file} (${notes.join("; ")})` : `opencode: not installed (${file})`;
}

function opencodeStatus(): string {
    const file = opencodeTargetFile();
    const { data } = loadOpencodeConfig(file);
    const mcp = data.mcp;
    const dir = opencodePluginDir(file);
    const listed = PLUGIN_KEYS.some((k) => pluginEntries(data, k).some((p) => p === OPENCODE_NPM_ENTRY || p === dir || OPENCODE_PIN_RE.test(p)));
    return (isPlainMcpObject(mcp) && "bili" in mcp) || listed ? "installed" : "not installed";
}

// — dsh ————————————————————————————————————————————————————————————————

// #966: single install lane = dsh's own plugin channel (#950). The installer
// drives `dsh plugin --profile <name> add|remove <spec>` per profile (dsh's
// pnpm forwarder) instead of writing managed blocks into cordis.patch.yml —
// one owner of each profile copy, one update path (auto-update re-runs the
// channel via refreshDshProfileBundles). Pre-unification managed blocks are
// migrated (stripped) on install/remove: coexistence duplicates the
// bili-native loader id and hard-fails dsh boot. The spec follows how THIS
// bili was installed (#925 rule): npm form → bare package name (registry),
// checkout/dev → absolute path (pnpm link:, tracks the live source).

function dshInstall(spec?: LaneInstallSpec): string {
    const root = selfPackageRoot();
    requireDistFile(path.join(root, "dist", "agent", "dsh-native.js"));
    let depSpec: string;
    let specNote = "";
    if (spec?.kind === "version") {
        depSpec = `${DSH_PACKAGE}@${spec.value}`;
        specNote = ` — pinned: dsh resolves ${depSpec} through its registry channel; a plain reinstall restores the default`;
    } else if (spec?.kind === "git") {
        if (!fs.existsSync(path.join(spec.root, "dist", "agent", "dsh-native.js"))) {
            throw new Error(`dsh: git spec copy not found or incomplete: ${spec.root} (missing dist/agent/dsh-native.js)`);
        }
        depSpec = path.resolve(spec.root);
        specNote = ` — git pin: ${spec.label} -> ${depSpec} (machine-local, like a checkout install)`;
    } else {
        // #925 spec rule: npm-form install → registry name (the forwarder resolves
        // it through the registry channel); checkout/dev build → abs path (the
        // forwarder turns it into a link: dep). No managed blocks, no patch
        // rewriting — dsh plugin is the channel.
        depSpec = isNpmInstallForm(root) ? DSH_PACKAGE : path.resolve(root);
    }
    const dirs = dshProfileDirs();
    const notes: string[] = [];
    for (const dir of dirs) {
        if (stripLegacyManagedBlock(dir)) notes.push(`${path.basename(dir)}: legacy managed block stripped`);
    }
    // A spec change must REPLACE the previous dep (dsh has no in-place dep
    // update): pnpm remove only accepts the package name, so remove
    // DSH_PACKAGE first (the declared spec is display-only).
    const replacing = spec !== undefined;
    for (const dir of dirs) {
        const name = path.basename(dir);
        if (replacing) {
            const cur = dshProfileDepSpec(dir);
            if (cur !== undefined) {
                runDshPlugin(["plugin", "--profile", name, "remove", DSH_PACKAGE]);
                notes.push(`${name}: previous dep ${cur} removed (spec change)`);
            }
        }
        runDshPlugin(["plugin", "--profile", name, "add", depSpec]);
    }
    return `installed ${DSH_PACKAGE} into ${dirs.length} dsh profile(s) under ${path.join(resolveDshHome(process.env), "profiles")} via 'dsh plugin --profile <name> add ${depSpec}'${specNote}${notes.length > 0 ? ` (${notes.join("; ")})` : ""} — restart dsh to load it`;
}

function dshRemove(): string {
    const notes: string[] = [];
    const touched = new Set<string>();
    for (const dir of dshProfileDirs()) {
        const name = path.basename(dir);
        if (dshProfileDependsOnBili(dir)) {
            runDshPlugin(["plugin", "--profile", name, "remove", DSH_PACKAGE]);
            touched.add(name);
            notes.push(`${name}: uninstalled via the dsh plugin channel`);
        }
        if (stripLegacyManagedBlock(dir)) {
            touched.add(name);
            notes.push(`${name}: legacy managed block stripped`);
        }
    }
    if (touched.size === 0) return "nothing to remove — no dsh profile carries billion-context";
    return `removed bili from ${touched.size} dsh profile(s) under ${path.join(resolveDshHome(process.env), "profiles")} (${notes.join("; ")}) — restart dsh to finish`;
}

function dshStatus(): string {
    const dirs = dshProfileDirs();
    const bundle = dirs.filter((dir) => dshBundleInstalled(dir));
    const withBlock = dirs.filter((dir) => dshHasLegacyManagedBlock(dir));
    if (bundle.length === dirs.length && dirs.length > 0) return `installed (dsh bundle in all ${dirs.length} profiles)`;
    if (bundle.length > 0) return `installed as a dsh bundle in ${bundle.length}/${dirs.length} profiles`;
    if (withBlock.length === dirs.length && dirs.length > 0) return "installed (legacy managed block — rerun 'bili plugin install dsh' to migrate to the dsh bundle channel)";
    if (withBlock.length > 0) return `legacy managed block in ${withBlock.length}/${dirs.length} profiles — rerun 'bili plugin install dsh' to migrate`;
    return "not installed";
}

/** True when the given profile (or, with no profile, ANY profile) carries the
 *  persistent native install — either the bundle-channel dep or a
 *  pre-unification managed block. The `bili dsh` launcher consults this
 *  before adding its own --patch overlay.
 *
 *  #7155: the launcher must ask about the profile it is ABOUT TO BOOT, not
 *  the machine. The old any-profile form made a bundle-less profile look
 *  installed whenever a sibling profile had the bundle: the overlay was
 *  skipped, the session ran with zero bili entries (no compression tools, no
 *  takeover, native compaction armed) and the launch note described the OTHER
 *  profile's state. Omitting `profile` keeps the machine-wide answer for the
 *  callers that genuinely need it (status/tests). */
export function dshNativeInstalled(env: NodeJS.ProcessEnv = process.env, profile?: string): boolean {
    let dirs: string[];
    try {
        dirs = dshProfileDirs(env);
    } catch {
        return false;
    }
    const scoped = profile === undefined || profile === ""
        ? dirs
        : dirs.filter((dir) => path.basename(dir) === profile);
    return scoped.some((dir) => dshBundleInstalled(dir) || dshHasLegacyManagedBlock(dir));
}

// — kimi ————————————————————————————————————————————————————————————————
// #963: Kimi Code (v2 engine) loads plugins from $KIMI_CODE_HOME/plugins with
// a machine-managed registry (installed.json) and runs the MANAGED COPY at
// plugins/managed/<id>/, so the installer writes there directly with absolute
// paths into THIS package's dist — plugin and proxy share one version and
// `npm i -g billion-context@latest` upgrades both. The plugin declares one
// stdio MCP server (the per-session bootstrap + ACP tool shell) and one
// SessionStart hook (attach-only fast path); config.toml itself is only
// touched at session start by those entries, never here.

const KIMI_PLUGIN_ID = "billion-context";

function kimiHome(): string {
    return resolveKimiHome(process.env);
}

function kimiManagedDir(): string {
    return path.join(kimiHome(), "plugins", "managed", KIMI_PLUGIN_ID);
}

function kimiRegistryFile(): string {
    return path.join(kimiHome(), "plugins", "installed.json");
}

interface KimiInstalledRecord {
    id: string;
    root: string;
    source: "local-path";
    enabled: boolean;
    installedAt: string;
    updatedAt?: string;
}

/** installed.json is machine-managed (kimi's own store writes it too) but is
 *  not user-authored prose — a corrupt registry is surfaced loudly instead of
 *  being silently re-created (§7.3). */
function readKimiInstalledRegistry(file: string): { version: number; plugins: KimiInstalledRecord[] } {
    let text: string;
    try {
        text = fs.readFileSync(file, "utf8");
    } catch (err) {
        if ((err as { code?: string }).code === "ENOENT") return { version: 1, plugins: [] };
        throw err;
    }
    const parsed = JSON.parse(text) as { version?: unknown; plugins?: unknown };
    if (!Array.isArray(parsed.plugins)) throw new Error(`${file} is corrupt (no plugins array) — fix or remove it, then retry`);
    return { version: typeof parsed.version === "number" ? parsed.version : 1, plugins: parsed.plugins as KimiInstalledRecord[] };
}

function writeJsonAtomic(file: string, data: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    // fsync before rename: a crash between write and rename otherwise leaves a
    // size-correct, VDL=0 zero file (#3157).
    const fd = fs.openSync(tmp, "w");
    try {
        fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
}

/** Kimi Code v2 floor: the plugin system (managed plugins + hooks + stdio MCP
 *  with the bundled-node fallback) requires the v2 engine. A missing binary or
 *  an old one throws with launcher-mode guidance rather than writing a dead
 *  manifest. */
function detectKimiVersion(env: NodeJS.ProcessEnv = process.env): string {
    const candidates: Array<{ cmd: string; viaShell: boolean }> = process.platform === "win32"
        ? [{ cmd: "kimi --version", viaShell: true }]
        : [{ cmd: "kimi", viaShell: false }, { cmd: path.join(resolveKimiHome(env), "bin", "kimi"), viaShell: false }];
    let out: string | undefined;
    for (const c of candidates) {
        try {
            out = c.viaShell
                ? execFileSync(c.cmd, { shell: true, timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
                : execFileSync(c.cmd, ["--version"], { timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
            break;
        } catch {}
    }
    if (out === undefined) throw new Error("kimi CLI not found on PATH or in $KIMI_CODE_HOME/bin — install Kimi Code first (`npm i -g @moonshot-ai/kimi-code`)");
    const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(out);
    if (m && parseInt(m[1], 10) < 2) {
        throw new Error(`Kimi Code ${m[0]} is too old for native mode (needs >= 2.0.0) — upgrade with \`npm i -g @moonshot-ai/kimi-code@latest\` and retry; \`bili kimi\` launcher mode still works`);
    }
    return m ? m[0] : out.trim();
}

function selfVersion(): string {
    try {
        return (JSON.parse(fs.readFileSync(path.join(selfPackageRoot(), "package.json"), "utf8")) as { version?: string }).version ?? "0.0.0";
    } catch {
        return "0.0.0";
    }
}

function kimiPluginManifest(root: string): Record<string, unknown> {
    return {
        name: KIMI_PLUGIN_ID,
        version: selfVersion(),
        description: "billion-context: ACP context-compression proxy (native mode)",
        mcpServers: { bili: { command: "node", args: [path.join(root, "dist", "kimi", "native-mcp.js")], cwd: "./" } },
        hooks: [{ event: "SessionStart", command: portableHookCommand("node", [path.join(root, "dist", "kimi", "bootstrap-hook.js")]), timeout: 30 }],
    };
}

function kimiInstall(): string {
    const root = selfPackageRoot();
    requireDistFile(path.join(root, "dist", "kimi", "native-mcp.js"));
    requireDistFile(path.join(root, "dist", "kimi", "bootstrap-hook.js"));
    const version = detectKimiVersion();
    const dir = kimiManagedDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "kimi.plugin.json"), `${JSON.stringify(kimiPluginManifest(root), null, 2)}\n`);
    const file = kimiRegistryFile();
    backupBeforeWrite(file);
    const reg = readKimiInstalledRegistry(file);
    const now = new Date().toISOString();
    const existing = reg.plugins.find((p) => p.id === KIMI_PLUGIN_ID);
    const record: KimiInstalledRecord = { id: KIMI_PLUGIN_ID, root: dir, source: "local-path", enabled: true, installedAt: existing?.installedAt ?? now, updatedAt: now };
    reg.plugins = existing ? reg.plugins.map((p) => (p.id === KIMI_PLUGIN_ID ? record : p)) : [...reg.plugins, record];
    writeJsonAtomic(file, reg);
    return `wrote the billion-context plugin into ${dir} (kimi ${version}) — start a new Kimi Code session to activate`;
}

function kimiRemove(): string {
    const notes: string[] = [];
    let removed = false;
    const dir = kimiManagedDir();
    if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        removed = true;
    }
    try {
        const reg = readKimiInstalledRegistry(kimiRegistryFile());
        const rest = reg.plugins.filter((p) => p.id !== KIMI_PLUGIN_ID);
        if (rest.length !== reg.plugins.length) writeJsonAtomic(kimiRegistryFile(), { version: reg.version, plugins: rest });
    } catch {}
    const restored = restoreKimiBackup({ log: (msg) => notes.push(msg) });
    if (restored.restored) notes.push("restored config.toml from the pre-install snapshot");
    else unrouteKimi({ log: (msg) => notes.push(msg) });
    return removed ? `removed the billion-context plugin${notes.length > 0 ? ` (${notes.join("; ")})` : ""} — start a new Kimi Code session to finish` : "not installed";
}

function kimiStatus(): string {
    const manifestOk = fs.existsSync(path.join(kimiManagedDir(), "kimi.plugin.json"));
    let registered = false;
    try {
        registered = readKimiInstalledRegistry(kimiRegistryFile()).plugins.some((p) => p.id === KIMI_PLUGIN_ID);
    } catch {}
    if (manifestOk && registered) return "installed";
    if (manifestOk || registered) return "partially installed — rerun 'bili plugin install kimi' to fix";
    return "not installed";
}

// — hermes (#958) ——————————————————————————————————————————————————————————————
// Python plugin: hermes's CLI agent plugin API is Python-only, so the lane copies
// the shipped source verbatim into the user plugin dir instead of pointing at dist.
// Enablement is delegated to `hermes plugins enable` — hermes owns config.yaml, we
// never parse it. The bili.json sidecar points the plugin at THIS install's
// dist/index.js + node runtime, so a global self-update moves both together.

const HERMES_PLUGIN_ID = "billion-context";
// cmd.exe's canonical "command missing" line (its exit code is not reliably
// 9009 when spawned via CreateProcess — CI-verified).
const CMD_NOT_FOUND_RE = /is not recognized as an internal or external command/i;

function hermesPluginDir(): string {
    return path.join(resolveHermesHome(process.env), "plugins", HERMES_PLUGIN_ID);
}

interface HermesSidecar {
    proxyScript: string;
    nodePath: string;
}

function runHermesCli(args: string[]): { ok: true } | { ok: false; reason: string } {
    try {
        // #679 spawn rules: on Windows a bare `hermes` name or a .cmd shim needs the
        // comspec wrap — a plain execFileSync("hermes") ENOENTs there. planDshSpawn
        // is the generic host-CLI planner (dsh-named for historical reasons).
        const plan = planDshSpawn("hermes", args);
        const res = spawnSync(plan.command, plan.args, {
            timeout: 15_000,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            windowsVerbatimArguments: plan.windowsVerbatimArguments,
            windowsHide: true,
        });
        if (res.error) return { ok: false, reason: (res.error as NodeJS.ErrnoException).code === "ENOENT" ? "not-found" : String(res.error) };
        if (res.status === 0) return { ok: true };
        if (process.platform === "win32" && (res.status === 9009 || CMD_NOT_FOUND_RE.test(res.stderr ?? ""))) return { ok: false, reason: "not-found" };
        const detail = (res.stderr ?? "").trim();
        return { ok: false, reason: detail || `exit ${res.status}` };
    } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
}

function hermesInstallCore(): void {
    const root = selfPackageRoot();
    const initSrc = fs.readFileSync(path.join(root, "hermes-plugin", "__init__.py"), "utf8");
    const yamlSrc = fs.readFileSync(path.join(root, "hermes-plugin", "plugin.yaml"), "utf8");
    requireDistFile(path.join(root, "dist", "index.js"));
    const dir = hermesPluginDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "__init__.py"), initSrc);
    fs.writeFileSync(path.join(dir, "plugin.yaml"), yamlSrc.replace(/^version:.*/m, `version: "${selfVersion()}"`));
    const sidecar: HermesSidecar = { proxyScript: path.join(root, "dist", "index.js"), nodePath: process.execPath };
    fs.writeFileSync(path.join(dir, "bili.json"), `${JSON.stringify(sidecar, null, 2)}\n`);
}

function hermesInstall(): string {
    hermesInstallCore();
    const dir = hermesPluginDir();
    const enable = runHermesCli(["plugins", "enable", HERMES_PLUGIN_ID]);
    if (enable.ok) return `wrote the billion-context plugin into ${dir} and enabled it — start a new hermes session to activate`;
    const hint = enable.reason === "not-found"
        ? "the hermes CLI was not found on PATH — enable it manually: hermes plugins enable billion-context"
        : `enabling via the hermes CLI failed (${enable.reason}) — enable it manually: hermes plugins enable billion-context`;
    return `wrote the billion-context plugin into ${dir}; ${hint}`;
}

function hermesRemove(): string {
    const dir = hermesPluginDir();
    if (!fs.existsSync(dir)) return "not installed";
    fs.rmSync(dir, { recursive: true, force: true });
    const disable = runHermesCli(["plugins", "disable", HERMES_PLUGIN_ID]);
    return disable.ok
        ? `removed the billion-context plugin (${dir}) and disabled it — start a new hermes session to finish`
        : `removed the billion-context plugin (${dir}); if hermes still lists it, disable it manually: hermes plugins disable billion-context`;
}

function hermesStatus(): string {
    const dir = hermesPluginDir();
    return fs.existsSync(path.join(dir, "__init__.py")) && fs.existsSync(path.join(dir, "bili.json")) ? "installed" : "not installed";
}

// — dispatch ————————————————————————————————————————————————————————————

// — zcode (#1145) ————————————————————————————————————————————————
// Native posture (claude#964 + kimi#963 combo): managed hook/MCP entries in
// <zcodeDataRoot>/cli/config.json point at THIS install's dist; provider-store
// routing happens per-session in src/zcode/, so no URL is frozen here.

const ZCODE_HOOK_ENTRY_RE = /(?:^|[\\/])zcode[\\/]bootstrap-hook\.(?:js|ts)$/;
const ZCODE_MCP_ENTRY_RE = /(?:^|[\\/])zcode[\\/]mcp-entry\.(?:js|ts)$/;

// #9979: upstream getDataBaseDir() = ZCODE_DATA_BASE_DIR > home,
// getZCodeDataRootDir() = join(base, ".zcode") — share the same derivation as
// client-config so install/status/doctor read the file ZCode itself reads.
function zcodeUserConfigFile(): string {
    return path.join(zcodeDataRoot(process.env), "cli", "config.json");
}

function zcodeAsPlain(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function zcodeArgsMatch(args: unknown, re: RegExp): boolean {
    return Array.isArray(args) && args.some((a) => typeof a === "string" && re.test(a));
}

function isOursZcodeHookEntry(entry: unknown): boolean {
    const hooks = zcodeAsPlain(entry)?.hooks;
    if (!Array.isArray(hooks)) return false;
    return hooks.some((h) => zcodeArgsMatch(zcodeAsPlain(h)?.args, ZCODE_HOOK_ENTRY_RE));
}

function isOursZcodeMcpServer(server: unknown): boolean {
    const s = zcodeAsPlain(server);
    return !!s && s.type === "stdio" && zcodeArgsMatch(s.args, ZCODE_MCP_ENTRY_RE);
}

/** Managed-block apply for <zcodeDataRoot>/cli/config.json (#1145). Pure over the
 *  parsed doc: enables hooks, upserts our SessionStart entry, and owns ONLY
 *  mcp.servers.bili when it already points at our dist — a user's own "bili"
 *  server throws instead of being clobbered (§7.3). */
function applyZcodeManagedConfig(doc: Record<string, unknown>, opts: { hookEntry: string; mcpEntry: string }): { data: Record<string, unknown>; notes: string[] } {
    const data = structuredClone(doc);
    const notes: string[] = [];
    const hooks = zcodeAsPlain(data.hooks) ?? {};
    if (hooks.enabled !== true) {
        hooks.enabled = true;
        notes.push("enabled hooks (hooks.enabled was off)");
    }
    const events = zcodeAsPlain(hooks.events) ?? {};
    const sessionStart = Array.isArray(events.SessionStart) ? [...(events.SessionStart as unknown[])] : [];
    const kept = sessionStart.filter((e) => !isOursZcodeHookEntry(e));
    if (kept.length !== sessionStart.length) notes.push("replaced a previous bili SessionStart entry");
    kept.push({ hooks: [{ type: "process", command: "node", args: [opts.hookEntry] }] });
    events.SessionStart = kept;
    hooks.events = events;
    data.hooks = hooks;
    const mcp = zcodeAsPlain(data.mcp) ?? {};
    const servers = zcodeAsPlain(mcp.servers) ?? {};
    if (servers.bili !== undefined && !isOursZcodeMcpServer(servers.bili)) {
        throw new Error(`${zcodeUserConfigFile()} already defines mcp.servers.bili owned by something else — rename or remove it first; refusing to overwrite`);
    }
    servers.bili = { type: "stdio", command: "node", args: [opts.mcpEntry] };
    mcp.servers = servers;
    data.mcp = mcp;
    return { data, notes };
}

function stripZcodeManagedConfig(doc: Record<string, unknown>): { data: Record<string, unknown>; removed: string[] } {
    const data = structuredClone(doc);
    const removed: string[] = [];
    const hooks = zcodeAsPlain(data.hooks);
    if (hooks) {
        const events = zcodeAsPlain(hooks.events);
        if (events && Array.isArray(events.SessionStart)) {
            const kept = (events.SessionStart as unknown[]).filter((e) => !isOursZcodeHookEntry(e));
            if (kept.length !== (events.SessionStart as unknown[]).length) {
                removed.push("hooks.events.SessionStart entry");
                if (kept.length > 0) events.SessionStart = kept;
                else delete events.SessionStart;
                if (Object.keys(events).length === 0) delete hooks.events;
                if (Object.keys(hooks).length === 0) delete data.hooks;
            }
        }
    }
    const mcp = zcodeAsPlain(data.mcp);
    if (mcp) {
        const servers = zcodeAsPlain(mcp.servers);
        if (servers && servers.bili !== undefined && isOursZcodeMcpServer(servers.bili)) {
            removed.push("mcp.servers.bili");
            delete servers.bili;
            if (Object.keys(servers).length === 0) delete mcp.servers;
            if (Object.keys(mcp).length === 0) delete data.mcp;
        }
    }
    return { data, removed };
}

function zcodeInstall(): string {
    const root = selfPackageRoot();
    const hookEntry = path.join(root, "dist", "zcode", "bootstrap-hook.js");
    const mcpEntry = path.join(root, "dist", "zcode", "mcp-entry.js");
    requireDistFile(hookEntry);
    requireDistFile(mcpEntry);
    const file = zcodeUserConfigFile();
    const { data, notes } = applyZcodeManagedConfig(readJson(file), { hookEntry, mcpEntry });
    writeJson(file, data);
    return `wrote the billion-context hook+MCP into ${file}${notes.length > 0 ? ` (${notes.join("; ")})` : ""} — start a new ZCode session to activate`;
}

function zcodeRemove(): string {
    const file = zcodeUserConfigFile();
    const notes: string[] = [];
    try {
        const doc = readJson(file);
        const { data, removed } = stripZcodeManagedConfig(doc);
        if (removed.length > 0) {
            // Revert hooks.enabled only when the pre-install snapshot shows we
            // are the reason it is on (never drop a user-owned switch).
            let bak: Record<string, unknown> | undefined;
            try {
                bak = JSON.parse(fs.readFileSync(`${file}.bili-bak`, "utf8")) as Record<string, unknown>;
            } catch {}
            const hooks = zcodeAsPlain(data.hooks);
            if (hooks && Object.keys(hooks).length === 1 && hooks.enabled === true) {
                const bakEnabled = zcodeAsPlain(bak?.hooks)?.enabled === true;
                if (!bakEnabled) delete hooks.enabled;
                if (Object.keys(hooks).length === 0) delete data.hooks;
            }
            writeJson(file, data);
        }
        for (const r of removed) notes.push(`removed ${r}`);
    } catch {}
    const restored = restoreZcodeBackup({ log: (msg) => notes.push(msg) });
    if (!restored.restored) unrouteZcode({ log: () => {} });
    return notes.length > 0 ? `removed the billion-context zcode lane (${notes.join("; ")}) — start a new ZCode session to finish` : "not installed";
}

function zcodeStatus(): string {
    let hasHook = false;
    let hasMcp = false;
    try {
        const doc = readJson(zcodeUserConfigFile());
        const sessionStart = zcodeAsPlain(zcodeAsPlain(doc.hooks)?.events)?.SessionStart;
        hasHook = Array.isArray(sessionStart) && (sessionStart as unknown[]).some(isOursZcodeHookEntry);
        hasMcp = isOursZcodeMcpServer(zcodeAsPlain(zcodeAsPlain(doc.mcp)?.servers)?.bili);
    } catch {}
    let status = hasHook && hasMcp ? "installed" : hasHook || hasMcp ? "partially installed — rerun 'bili plugin install zcode' to fix" : "not installed";
    try {
        const routed = inspectZcodeRouting(resolveZcodeDataDir(process.env));
        if (routed && routed.wrapped.length > 0) status += ` (routing ${routed.kind} store: ${routed.wrapped.map((w) => w.id).join(", ")})`;
    } catch {}
    return status;
}

// — workbuddy (#7456) ————————————————————————————————————————————————————————
// WorkBuddy Desktop (Electron) embeds a CodeBuddy Code CLI fork: every agent
// session — the desktop-hosted sidecar and manual CLI runs — is that CLI, so
// its model traffic can be routed through bili by wrapping the endpoint in
// the user settings file. The CLI resolves `env.CODEBUDDY_BASE_URL` from
// settings BEFORE process.env (per-key settings read, decompiled evidence in
// issue #7456), which is what makes the desktop path work despite the app
// spawning its CLI with an explicit env allowlist. Pure wire mode by design:
// desktop-spawned sessions run with --strict-mcp-config, which blocks every
// user/project/local MCP scope, so a host tool face (MCP entry, plugin
// header) is impossible for the app's own sessions — compression rides the
// proxy instead.

/** WorkBuddy's product endpoint — the upstream baked in when no relay is
 *  configured and the settings file carries no base URL of its own. */
export const WORKBUDDY_DEFAULT_UPSTREAM = "https://www.workbuddy.ai";

/** <WORKBUDDY_CONFIG_DIR | CODEBUDDY_CONFIG_DIR | ~/.workbuddy> — the CLI
 *  resolves the config home in exactly this order. */
export function workbuddyConfigDir(env: NodeJS.ProcessEnv = process.env): string {
    const raw = (env.WORKBUDDY_CONFIG_DIR || env.CODEBUDDY_CONFIG_DIR)?.trim();
    return raw !== undefined && raw.length > 0 ? raw : path.join(os.homedir(), ".workbuddy");
}

export function workbuddySettingsFile(env: NodeJS.ProcessEnv = process.env): string {
    return path.join(workbuddyConfigDir(env), "settings.json");
}

/** True for a base-URL value written by a bili managed block: loopback
 *  /bili/-wrapped upstream. Same ownership rule as the claude lane — any
 *  port matches, so an older install's port is rewritten, not orphaned. */
export function isBiliWorkbuddyBaseUrl(value: unknown): boolean {
    if (typeof value !== "string") return false;
    return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/bili\/https?:\/\//.test(value);
}

/** The inverse of the wrap: strip a bili wrapper (any loopback port) from a
 *  base URL. Returns undefined for anything not written by us. */
function unwrapBiliWbBaseUrl(value: string): string | undefined {
    const m = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/bili\/(https?:\/\/.+)$/.exec(value);
    return m ? m[1] : undefined;
}

/** Upstream to bake at INSTALL time: an explicit BILI_WORKBUDDY_UPSTREAM relay wins
 *  (documented user override); otherwise preserve the relay a previous
 *  install wrapped; otherwise the product endpoint. A foreign, un-wrapped
 *  value is never fed back as an upstream — apply skips foreign values. */
export function workbuddyInstallUpstream(existingBaseUrl: unknown, env: NodeJS.ProcessEnv = process.env): string {
    const relay = env.BILI_WORKBUDDY_UPSTREAM?.trim();
    if (relay !== undefined && relay.length > 0) return relay.replace(/\/+$/, "");
    const raw = typeof existingBaseUrl === "string" ? existingBaseUrl.trim() : "";
    return (raw.length > 0 ? unwrapBiliWbBaseUrl(raw) : undefined) ?? WORKBUDDY_DEFAULT_UPSTREAM;
}

/** The loopback origin the managed block bakes in: an explicit BILI_WORKBUDDY_PROXY
 *  override, else the resident default (manual `bili start`, the panel). The
 *  block is static config with no per-session bootstrap, so it pins the
 *  resident — a lane-zone port would die with its session. */
export function workbuddyNativeOrigin(env: NodeJS.ProcessEnv = process.env): string {
    const explicit = env.BILI_WORKBUDDY_PROXY?.trim();
    if (explicit !== undefined && explicit.length > 0) return explicit.replace(/\/+$/, "");
    return "http://127.0.0.1:8787";
}

/** Install-time liveness for the warning: a proxy instance is recorded AND
 *  its origin matches the one the managed block pins AND its pid is alive.
 *  Origin-matching keeps the check honest — a live LANE-zone instance on
 *  another port does not make the pinned origin reachable, and a dead pid
 *  with a stale record does not fake health. */
function pinnedOriginLive(origin: string): boolean {
    const inst = readProxyInstanceFile();
    if (inst === undefined || inst.origin !== origin) return false;
    if (!isProxyInstanceFile(inst)) return true;
    return isPidAlive(inst.pid);
}

/** Pure merge of the #7456 managed block into parsed settings (install
 *  path). Never clobbers user keys: a foreign CODEBUDDY_BASE_URL is reported
 *  and skipped, not overwritten (same rule as the claude lane); an explicit
 *  `autoCompactEnabled: true` is honored. Returns the mutated copy plus human
 *  notes. Exported for tests. */
export function applyWorkbuddyManagedSettings(settings: Record<string, unknown>, opts: { origin: string; upstream: string; relay?: string }): { data: Record<string, unknown>; notes: string[] } {
    const data = structuredClone(settings);
    const notes: string[] = [];
    const env = (data.env !== null && typeof data.env === "object" && !Array.isArray(data.env) ? data.env : {}) as Record<string, unknown>;
    const cur = env.CODEBUDDY_BASE_URL;
    const prefix = opts.origin.replace(/\/+$/, "") + "/bili/";
    const target = prefix + opts.upstream;
    const isRelayMatch = opts.relay !== undefined && opts.relay.length > 0 && typeof cur === "string" && cur.replace(/\/+$/, "") === opts.relay.replace(/\/+$/, "");
    const isWrappingCur = typeof cur === "string" && unwrapBiliWbBaseUrl(target) === cur.replace(/\/+$/, "");
    if (cur === undefined || cur === null || isBiliWorkbuddyBaseUrl(cur) || isRelayMatch || isWrappingCur) {
        if (cur !== target) {
            env.CODEBUDDY_BASE_URL = target;
            notes.push("env.CODEBUDDY_BASE_URL pinned to the bili proxy");
        }
        const gated = data.autoCompactEnabled;
        if (gated === undefined || gated === null) {
            data.autoCompactEnabled = false;
            notes.push("autoCompactEnabled=false (bili owns compression; manual compaction survives)");
        } else if (gated === false) {
            // Already gated — an earlier install or the user set it.
        } else if (gated === true) {
            notes.push("autoCompactEnabled left untouched (explicit true — host auto-compact stays on)");
        } else {
            notes.push(`autoCompactEnabled left untouched (foreign value ${JSON.stringify(gated)})`);
        }
    } else {
        notes.push(`env.CODEBUDDY_BASE_URL left untouched (foreign value ${JSON.stringify(cur)} — unset it or set BILI_WORKBUDDY_UPSTREAM, then reinstall)`);
        notes.push("autoCompactEnabled left untouched (bili proxy bypassed — foreign CODEBUDDY_BASE_URL)");
    }
    if (Object.keys(env).length > 0) data.env = env;
    return { data, notes };
}

export function stripWorkbuddyManagedSettings(settings: Record<string, unknown>): { data: Record<string, unknown>; removed: string[] } {
    const data = structuredClone(settings);
    const removed: string[] = [];
    const env = (data.env !== null && typeof data.env === "object" && !Array.isArray(data.env) ? data.env : undefined) as Record<string, unknown> | undefined;
    if (env !== undefined) {
        if (isBiliWorkbuddyBaseUrl(env.CODEBUDDY_BASE_URL)) {
            delete env.CODEBUDDY_BASE_URL;
            removed.push("env.CODEBUDDY_BASE_URL");
        }
        if (Object.keys(env).length === 0) delete data.env;
    }
    if (data.autoCompactEnabled === false) {
        delete data.autoCompactEnabled;
        removed.push("autoCompactEnabled");
    }
    return { data, removed };
}

function workbuddyInstall(): string {
    const file = workbuddySettingsFile();
    const settings = readJson(file);
    const cur = (settings.env as Record<string, unknown> | undefined)?.CODEBUDDY_BASE_URL;
    const origin = workbuddyNativeOrigin();
    const { data, notes } = applyWorkbuddyManagedSettings(settings, { origin, upstream: workbuddyInstallUpstream(cur), relay: process.env.BILI_WORKBUDDY_UPSTREAM?.trim() });
    if (JSON.stringify(data) !== JSON.stringify(settings)) writeJson(file, data);
    if (!pinnedOriginLive(origin)) notes.push(`no bili proxy reachable at ${origin} — start a resident bili (panel or 'bili start') first; WorkBuddy sessions cannot reach their model until it is up`);
    return `wrote the billion-context WorkBuddy routing into ${file} (${notes.join("; ")}) — start or restart WorkBuddy to activate`;
}

function workbuddyRemove(): string {
    const file = workbuddySettingsFile();
    const notes: string[] = [];
    try {
        const { data, removed } = stripWorkbuddyManagedSettings(readJson(file));
        if (removed.length > 0) {
            writeJson(file, data);
            for (const r of removed) notes.push(`removed ${r}`);
        }
    } catch {}
    return notes.length > 0 ? `removed the billion-context WorkBuddy lane (${notes.join("; ")}) — restart WorkBuddy to finish` : "not installed";
}

function workbuddyStatus(): string {
    let installed = false;
    let origin: string | undefined;
    let gated = false;
    try {
        const doc = readJson(workbuddySettingsFile());
        const cur = (doc.env as Record<string, unknown> | undefined)?.CODEBUDDY_BASE_URL;
        if (typeof cur === "string" && isBiliWorkbuddyBaseUrl(cur)) {
            installed = true;
            const i = cur.indexOf("/bili/");
            origin = i > 0 ? cur.slice(0, i) : undefined;
        }
        gated = doc.autoCompactEnabled === false;
    } catch {}
    if (!installed) return "not installed";
    return `installed${origin !== undefined ? ` (routing ${origin})` : ""}${gated ? " (auto-compact gated)" : ""}`;
}

// — doctor (#1235) —————————————————————————————————————————————————————

/** Structured per-lane presence for `bili doctor`: what the lane's entries
 *  point at, which on-disk copy it loads, and the copy's version when
 *  resolvable. Read-only. Multi-face probes degrade to partial info on
 *  malformed config; single-source probes (pi/opencode/zcode) propagate the
 *  parse error so doctor reports a broken probe instead of a false "absent". */
interface LanePresence {
    installed: boolean;
    pointers: string[];
    targets: string[];
    form: "npm" | "local-path" | "managed-block" | "none";
    copyVersion?: string;
    profiles?: Array<{ name: string; spec?: string; pinned: boolean; bundleInstalled: boolean; copyVersion?: string }>;
}

function laneAbsent(): LanePresence {
    return { installed: false, pointers: [], targets: [], form: "none" };
}

function pkgVersionAt(rootDir: string): string | undefined {
    try {
        const v = (JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")) as { version?: unknown }).version;
        return typeof v === "string" ? v : undefined;
    } catch {
        return undefined;
    }
}

/** Package root three levels above a <root>/dist/<sub>/<file>.js entry. */
function rootFromDistFile(file: string): string {
    return path.dirname(path.dirname(path.dirname(file)));
}

// #2260(F): cache spec slots are `billion-context@<spec>`; for registry
// installs <spec> is a dotted version, which lexicographic sort mis-orders
// ("0.1.9" > "0.1.186" because '9' > '1'). Compare all-numeric specs per
// segment; anything non-numeric ("latest", file: specs) falls back to plain
// string order — same relative position as before.
function compareSpecSlots(a: string, b: string): number {
    const SPEC_PREFIX = "billion-context@";
    const av = a.startsWith(SPEC_PREFIX) ? a.slice(SPEC_PREFIX.length) : a;
    const bv = b.startsWith(SPEC_PREFIX) ? b.slice(SPEC_PREFIX.length) : b;
    const segments = (s: string): number[] | null => {
        const parts = s.split(".");
        if (parts.length === 0) return null;
        const out: number[] = [];
        for (const p of parts) {
            if (!/^\d+$/.test(p)) return null;
            out.push(Number(p));
        }
        return out;
    };
    const an = segments(av);
    const bn = segments(bv);
    if (an !== null && bn !== null) {
        const len = Math.max(an.length, bn.length);
        for (let i = 0; i < len; i++) {
            const d = (an[i] ?? 0) - (bn[i] ?? 0);
            if (d !== 0) return d;
        }
        return 0;
    }
    return av.localeCompare(bv);
}

/** #1234/#2199: on-disk root of the OpenCode v2 cache copy of billion-context —
 *  $XDG_CACHE_HOME/opencode/npm/billion-context@<spec>/<ts>/node_modules/billion-
 *  context (newest spec slot, newest timestamp wins). Read-only; undefined when
 *  no cache copy exists. Lets doctor / `plugin update` report the ACTUAL load
 *  path + disk version instead of guessing or claiming "not resolvable". Bili
 *  reads/updates this INNER copy only — it never edits opencode's outer
 *  package.json/package-lock.json nor deletes its cache, so drift between the
 *  outer lockfile and the inner package version is expected and left alone. */
export function opencodeCacheCopyRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const xdgCache = env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.trim().length > 0 ? env.XDG_CACHE_HOME : path.join(os.homedir(), ".cache");
    const npm = path.join(xdgCache, "opencode", "npm");
    let slots: string[];
    try {
        slots = fs.readdirSync(npm);
    } catch {
        return undefined;
    }
    for (const slot of slots.filter((s) => s.startsWith("billion-context@")).sort(compareSpecSlots).reverse()) {
        let stamps: string[];
        try {
            stamps = fs.readdirSync(path.join(npm, slot));
        } catch {
            continue;
        }
        for (const stamp of stamps.sort().reverse()) {
            const root = path.join(npm, slot, stamp, "node_modules", DSH_PACKAGE);
            try {
                fs.accessSync(root);
                return root;
            } catch {}
        }
    }
    return undefined;
}

export function inspectLanePresence(agent: PluginAgent): LanePresence {
    if (agent === "pi") {
        const root = selfPackageRoot();
        const list = piPackageStrings(readJson(piSettingsFile()).packages);
        const entries = list.filter((p) => isBiliPiEntry(p, root) || p === piEntryFor(root));
        if (entries.length === 0) return laneAbsent();
        // #2850: every npm spec form (plain / @pinned / @latest) resolves to
        // the SAME pi-managed copy directory — the spec suffix never changes
        // the folder name — so match the form, not just the exact unpinned
        // string, and probe the real materialization path (piNpmCopyRoot).
        if (entries.some((p) => /^npm:billion-context(@|$)/.test(p))) {
            const store = piNpmCopyRoot(process.env);
            return {
                installed: true,
                pointers: entries,
                targets: fs.existsSync(store) ? [store] : [],
                form: "npm",
                copyVersion: pkgVersionAt(store),
            };
        }
        const abs = entries.find((p) => path.isAbsolute(p));
        return {
            installed: true,
            pointers: entries,
            targets: abs !== undefined ? [abs] : [],
            form: "local-path",
            copyVersion: abs !== undefined ? pkgVersionAt(abs) : undefined,
        };
    }
    if (agent === "omp") {
        let text: string;
        try {
            text = fs.readFileSync(ompConfigFile(), "utf8");
        } catch {
            return laneAbsent();
        }
        const lines = text.split("\n");
        const values = ompExtensionItemLines(text).map((i) => ompEntryValue(lines[i]!)).filter((v) => OMP_ENTRY_RE.test(v));
        if (values.length === 0) return laneAbsent();
        const targets = values.filter((v) => path.isAbsolute(v));
        const first = targets[0];
        return {
            installed: true,
            pointers: values,
            targets,
            form: "local-path",
            copyVersion: first !== undefined ? pkgVersionAt(rootFromDistFile(first)) : undefined,
        };
    }
    if (agent === "claude") {
        const out = laneAbsent();
        try {
            const data = readJson(claudeSettingsFile());
            const baseUrl = (data.env as Record<string, unknown> | undefined)?.ANTHROPIC_BASE_URL;
            if (typeof baseUrl === "string" && isBiliClaudeBaseUrl(baseUrl)) {
                out.installed = true;
                out.pointers.push(`env.ANTHROPIC_BASE_URL=${baseUrl}`);
            }
        } catch {}
        try {
            const mcpData = readJson(claudeMcpJson()) as { mcpServers?: Record<string, unknown> };
            const bili = isPlainMcpObject(mcpData.mcpServers) ? mcpData.mcpServers.bili : undefined;
            if (claudeMcpEntryOwned(bili)) {
                const s = bili;
                out.installed = true;
                const args = Array.isArray(s.args) ? (s.args as unknown[]).map(String) : [];
                out.pointers.push([s.command, ...args].filter((x) => typeof x === "string" && x.length > 0).join(" "));
                const script = args[0];
                if (script !== undefined && path.isAbsolute(script)) {
                    out.targets.push(script);
                    out.copyVersion = out.copyVersion ?? pkgVersionAt(rootFromDistFile(script));
                }
            }
        } catch {}
        if (out.installed) out.form = "managed-block";
        return out;
    }
    if (agent === "codex") {
        let text: string;
        try {
            text = fs.readFileSync(codexToml(), "utf8");
        } catch {
            return laneAbsent();
        }
        if (codexStatus() === "not installed") return laneAbsent();
        const start = text.indexOf("[mcp_servers.bili]");
        if (start < 0) {
            // Native faces only (route/hook/skill), no MCP block — reachable
            // via hand-editing (install/remove write/strip all faces together).
            // Report the faces as installed without inventing an MCP pointer.
            return {
                installed: true,
                pointers: ["native faces (route/hook/skill); no [mcp_servers.bili] block"],
                targets: [],
                form: "none",
            };
        }
        const rest = text.slice(start);
        const nextSection = /^\[[^\]\n]+\]/m.exec(rest.slice(1));
        const block = nextSection !== null ? rest.slice(0, 1 + nextSection.index) : rest;
        const unquote = (raw: string): string => {
            try {
                const parsed: unknown = JSON.parse(raw);
                return typeof parsed === "string" ? parsed : raw.replace(/^["']|["']$/g, "");
            } catch {
                return raw.replace(/^["']|["']$/g, "");
            }
        };
        const cmdMatch = /^command\s*=\s*(.+?)\s*$/m.exec(block);
        const command = cmdMatch?.[1] ? unquote(cmdMatch[1]) : "";
        const argsMatch = /^args\s*=\s*\[(.*)\]\s*$/m.exec(block);
        let args: string[] = [];
        if (argsMatch?.[1]) {
            try {
                args = (JSON.parse(`[${argsMatch[1]}]`) as unknown[]).filter((x): x is string => typeof x === "string");
            } catch {
                args = [...argsMatch[1].matchAll(/["']([^"']*)["']/g)].map((m) => m[1]!);
            }
        }
        const targets = args.filter((a) => path.isAbsolute(a) && /\.js$/.test(a));
        const first = targets[0];
        return {
            installed: true,
            pointers: [`[mcp_servers.bili] command=${command || "?"} args=[${args.join(", ")}]`],
            targets,
            form: "managed-block",
            copyVersion: first !== undefined ? pkgVersionAt(rootFromDistFile(first)) : undefined,
        };
    }
    if (agent === "opencode") {
        const file = opencodeTargetFile();
        const { data } = loadOpencodeConfig(file);
        const dir = opencodePluginDir(file);
        const listed = PLUGIN_KEYS.flatMap((k) => pluginEntries(data, k)).filter((p) => p === OPENCODE_NPM_ENTRY || p === dir || OPENCODE_PIN_RE.test(p));
        const hasMcp = isPlainMcpObject(data.mcp) && "bili" in data.mcp;
        if (listed.length === 0 && !hasMcp) return laneAbsent();
        const out: LanePresence = { installed: true, pointers: [...listed], targets: [], form: "none" };
        if (hasMcp) out.pointers.push("mcp.bili");
        if (listed.includes(OPENCODE_NPM_ENTRY)) {
            out.form = "npm";
            // #1234/#2199: the bare npm entry is materialized into opencode's
            // cache — surface the actual copy root + disk version so doctor can
            // report staleness honestly instead of "version not resolvable".
            const cacheRoot = opencodeCacheCopyRoot();
            if (cacheRoot !== undefined) {
                out.targets.push(cacheRoot);
                out.copyVersion = pkgVersionAt(cacheRoot);
            }
        } else if (listed.includes(dir)) {
            out.form = "local-path";
            out.targets.push(path.join(dir, "index.js"));
            out.copyVersion = pkgVersionAt(dir);
        }
        return out;
    }
    if (agent === "dsh") {
        let dirs: string[];
        try {
            dirs = dshProfileDirs();
        } catch {
            return laneAbsent();
        }
        const profiles = dirs.flatMap((dir) => {
            const spec = dshProfileDepSpec(dir);
            const bundled = dshBundleInstalled(dir);
            if (spec === undefined && !bundled) return [];
            return [{
                name: path.basename(dir),
                spec,
                pinned: spec !== undefined && !isRegistryDepSpec(spec),
                bundleInstalled: bundled,
                copyVersion: bundled ? pkgVersionAt(path.join(dir, "node_modules", DSH_PACKAGE)) : undefined,
            }];
        });
        if (profiles.length === 0) return laneAbsent();
        return {
            installed: true,
            pointers: profiles.map((p) => `${p.name}: ${p.spec ?? "(no dep)"}`),
            targets: [],
            form: profiles.some((p) => p.pinned) ? "local-path" : "npm",
            profiles,
        };
    }
    if (agent === "kimi") {
        const manifestFile = path.join(kimiManagedDir(), "kimi.plugin.json");
        const manifestOk = fs.existsSync(manifestFile);
        let registered = false;
        try {
            registered = readKimiInstalledRegistry(kimiRegistryFile()).plugins.some((p) => p.id === KIMI_PLUGIN_ID);
        } catch {}
        if (!manifestOk && !registered) return laneAbsent();
        const out: LanePresence = { installed: manifestOk && registered, pointers: [], targets: [], form: "local-path" };
        if (!out.installed) out.pointers.push(manifestOk ? "manifest present but registry record missing" : "registry record present but manifest missing");
        try {
            const man = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
            const mcpArgs = zcodeAsPlain(zcodeAsPlain(man.mcpServers)?.bili)?.args;
            for (const a of Array.isArray(mcpArgs) ? (mcpArgs as unknown[]).map(String) : []) {
                if (path.isAbsolute(a)) out.targets.push(a);
            }
            const hookCmd = Array.isArray(man.hooks)
                ? (man.hooks as unknown[]).map((h) => zcodeAsPlain(h)?.command).find((c): c is string => typeof c === "string")
                : undefined;
            if (hookCmd !== undefined) {
                const script = hookCmd.trim().split(/\s+/).pop();
                if (script !== undefined && path.isAbsolute(script)) out.targets.push(script);
            }
        } catch {}
        const first = out.targets[0];
        if (first !== undefined) out.copyVersion = pkgVersionAt(rootFromDistFile(first));
        return out;
    }
    if (agent === "hermes") {
        const dir = hermesPluginDir();
        if (!fs.existsSync(path.join(dir, "__init__.py"))) return laneAbsent();
        const out: LanePresence = { installed: true, pointers: [dir], targets: [], form: "local-path" };
        try {
            const sidecar = JSON.parse(fs.readFileSync(path.join(dir, "bili.json"), "utf8")) as HermesSidecar;
            if (typeof sidecar.proxyScript === "string" && sidecar.proxyScript.length > 0) out.targets.push(sidecar.proxyScript);
        } catch {}
        try {
            const yaml = fs.readFileSync(path.join(dir, "plugin.yaml"), "utf8");
            const m = /^version:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(yaml);
            if (m?.[1]) out.copyVersion = m[1];
        } catch {}
        return out;
    }
    if (agent === "workbuddy") {
        try {
            const cur = (readJson(workbuddySettingsFile()).env as Record<string, unknown> | undefined)?.CODEBUDDY_BASE_URL;
            if (typeof cur === "string" && isBiliWorkbuddyBaseUrl(cur)) {
                return { installed: true, pointers: [`env.CODEBUDDY_BASE_URL=${cur}`], targets: [], form: "managed-block" };
            }
        } catch {}
        return laneAbsent();
    }
    // zcode
    const doc = readJson(zcodeUserConfigFile());
    const sessionStart = zcodeAsPlain(zcodeAsPlain(doc.hooks)?.events)?.SessionStart;
    const hasHook = Array.isArray(sessionStart) && (sessionStart as unknown[]).some(isOursZcodeHookEntry);
    const mcpBili = zcodeAsPlain(zcodeAsPlain(doc.mcp)?.servers)?.bili;
    const hasMcp = isOursZcodeMcpServer(mcpBili);
    if (!hasHook && !hasMcp) return laneAbsent();
    const out: LanePresence = { installed: hasHook && hasMcp, pointers: [], targets: [], form: "managed-block" };
    if (!out.installed) out.pointers.push(hasHook ? "hook present, MCP face missing" : "MCP face present, hook missing");
    const collectArgs = (args: unknown): void => {
        for (const a of Array.isArray(args) ? (args as unknown[]).map(String) : []) {
            if (path.isAbsolute(a) && /\.(js|ts)$/.test(a)) out.targets.push(a);
        }
    };
    if (Array.isArray(sessionStart)) {
        for (const e of sessionStart as unknown[]) {
            if (!isOursZcodeHookEntry(e)) continue;
            const hooks = zcodeAsPlain(e)?.hooks;
            if (Array.isArray(hooks)) for (const h of hooks as unknown[]) collectArgs(zcodeAsPlain(h)?.args);
        }
    }
    if (hasMcp) collectArgs(zcodeAsPlain(mcpBili)?.args);
    const first = out.targets[0];
    if (first !== undefined) out.copyVersion = pkgVersionAt(rootFromDistFile(first));
    return out;
}

export function isPluginAgent(value: string): value is PluginAgent {
    return (PLUGIN_AGENTS as readonly string[]).includes(value);
}

export function pluginInstall(agent: PluginAgent, opts: { withMcp?: boolean; spec?: LaneInstallSpec } = {}): string {
    if (opts.spec !== undefined) {
        const supported: PluginAgent[] = ["opencode", "pi", "dsh"];
        if (!supported.includes(agent)) {
            throw new Error(
                `${agent}: per-lane spec is not supported — this lane is PATH-BASED: it loads the dist/ of the ACTIVE global bili install (see #925), ` +
                `so its version follows the global one. Change it with \`bili update [version]\` (published) or \`bili install <ref>\` (git). ` +
                `Lanes with their own version channel: ${supported.join(", ")}.`,
            );
        }
    }
    return agent === "pi" ? piInstall(opts.spec) : agent === "omp" ? ompInstall() : agent === "claude" ? claudeInstall() : agent === "codex" ? codexInstall(false) : agent === "dsh" ? dshInstall(opts.spec) : agent === "kimi" ? kimiInstall() : agent === "hermes" ? hermesInstall() : agent === "zcode" ? zcodeInstall() : agent === "workbuddy" ? workbuddyInstall() : opencodeInstall(opts.withMcp === true, opts.spec);
}

export function pluginRemove(agent: PluginAgent): string {
    return agent === "pi" ? piRemove() : agent === "omp" ? ompRemove() : agent === "claude" ? claudeRemove() : agent === "codex" ? codexRemove() : agent === "dsh" ? dshRemove() : agent === "kimi" ? kimiRemove() : agent === "hermes" ? hermesRemove() : agent === "zcode" ? zcodeRemove() : agent === "workbuddy" ? workbuddyRemove() : opencodeRemove();
}

/** #2155 uninstall guardrail (advisory half): `bili plugin remove <agent>`
 * should tell the user that already-open client windows keep talking to the
 * proxy as zombie plugin sessions (their MCP subprocess died with the remove,
 * but the session binding is sticky). The proxy side self-heals those sessions
 * (degrade to proxy mode); this note closes the loop for the human. Best-effort:
 * any failure (no proxy, endpoint down, odd shape) stays silent. */
export async function warnActivePluginSessions(agent: PluginAgent): Promise<string> {
    try {
        const inst = readProxyInstanceFile();
        if (inst === undefined) return "";
        const res = await fetch(inst.origin.replace(/\/$/, "") + "/__bili/sessions", { signal: AbortSignal.timeout(2500), headers: { accept: "application/json" } });
        if (!res.ok) return "";
        const data = (await res.json()) as { sessions?: Array<Record<string, unknown>> };
        const sessions = Array.isArray(data.sessions) ? data.sessions : [];
        const cutoff = Date.now() - 10 * 60 * 1000;
        let live = 0;
        for (const s of sessions) {
            const hint = typeof s["clientHint"] === "string" ? s["clientHint"] : "";
            const seen = typeof s["lastSeen"] === "string" ? Date.parse(s["lastSeen"]) : Number.NaN;
            if (hint === agent && Number.isFinite(seen) && seen >= cutoff) live += 1;
        }
        if (live === 0) return "";
        return `note: ${live} active ${agent} session(s) seen in the last 10 minutes — already-open client windows keep running; their plugin lane is gone and the proxy self-heals them to proxy mode (#2155). Reload/restart the client to fully detach.`;
    } catch {
        return "";
    }
}

export interface PluginStatusRow {
    agent: string;
    status: string;
    channel: string;
    /** On-disk version of the billion-context copy this lane loads (#2325);
     *  undefined when not resolvable from disk. */
    copyVersion?: string;
}

/** The billion-context version(s) a lane's on-disk copy actually loads
 *  (#2325). Single-face lanes → that copy's version; dsh (one row, N profiles)
 *  → the distinct per-profile versions joined with "," so cross-profile drift
 *  stays visible. undefined when nothing is resolvable. */
function laneCopyVersion(presence: LanePresence): string | undefined {
    if (!presence.installed) return undefined;
    if (presence.profiles !== undefined) {
        const set = [...new Set(presence.profiles.map((p) => p.copyVersion).filter((v): v is string => v !== undefined))];
        return set.length > 0 ? set.join(",") : undefined;
    }
    return presence.copyVersion;
}

export function pluginStatusAll(): PluginStatusRow[] {
    const checks: Array<[PluginAgent, () => string]> = [
        ["pi", piStatus],
        ["omp", ompStatus],
        ["claude", claudeStatus],
        ["codex", codexStatus],
        ["opencode", opencodeStatus],
        ["dsh", dshStatus],
        ["kimi", kimiStatus],
        ["hermes", hermesStatus],
        ["zcode", zcodeStatus],
        ["workbuddy", workbuddyStatus],
    ];
    return checks.map(([agent, check]) => {
        let copyVersion: string | undefined;
        try {
            copyVersion = laneCopyVersion(inspectLanePresence(agent));
        } catch {
            copyVersion = undefined;
        }
        try {
            return { agent, status: check(), channel: UPDATE_CHANNEL[agent], copyVersion };
        } catch (err) {
            return { agent, status: `error: ${err instanceof Error ? err.message : String(err)}`, channel: UPDATE_CHANNEL[agent], copyVersion };
        }
    });
}

// #991 single-writer: every lane's update path, user-facing. Host-managed
// copies (pi's npm entry, opencode's DATA-HOME plugin tree) are only ever updated
// by their host; EXCEPT the opencode v2 CACHE copy (~/.cache/opencode/npm/...),
// which is bili-owned IN PLACE and self-updates through its own proxy (#1234) — a
// different tree from the data-home one. dsh profile bundles track the global
// version; reference lanes (omp/claude/codex/kimi/hermes/zcode) follow the global
// bili install itself — hermes additionally re-copies its Python files via
// `bili plugin update hermes`.
export const UPDATE_CHANNEL: Record<PluginAgent, string> = {
    pi: "pi update --extension npm:billion-context (pi owns the npm copy; its proxy self-drives the refresh every check cycle, #1196)",
    omp: "the global bili install (entry points at it)",
    claude: "the global bili install (hook/MCP point at it)",
    codex: "the global bili install (the mcp launcher shells out to it)",
    opencode: "the cache copy self-updates in place via its own proxy (#1234); OpenCode v2 'plugin update' is an extra manual channel — reload/restart OpenCode after a disk update to activate",
    dsh: "the global bili self-update (profile bundles track it)",
    kimi: "the global bili install (plugin points at its dist)",
    hermes: "the global bili install (sidecar points at its dist); `bili plugin update hermes` re-copies the plugin",
    zcode: "the global bili install (hook/MCP point at its dist)",
    workbuddy: "the resident bili proxy (pure config routing — no copy to update)",
};

/** Render `bili plugin list` as an aligned table with a version column (#2325).
 *  Version cell = on-disk copy version this lane loads: "—" when not installed
 *  / probe errored, "unknown" when installed but unresolvable from disk, else
 *  the resolved version. It NEVER falls back to the running CLI version; the
 *  on-disk copy may lag a still-running session until reload/restart. */
export function renderPluginList(rows: PluginStatusRow[]): string {
    const cells = rows.map((r) => {
        const hidden = r.status === "not installed" || r.status.startsWith("error");
        return {
            agent: r.agent,
            status: r.status,
            version: hidden ? "—" : (r.copyVersion ?? "unknown"),
            channel: hidden ? "" : r.channel,
        };
    });
    const wAgent = Math.max("agent".length, ...cells.map((c) => c.agent.length));
    const wVersion = Math.max("version".length, ...cells.map((c) => c.version.length));
    // Status is unbounded free text (multi-profile summaries, probe errors that
    // carry file paths) — cap the padded width so one long row cannot stretch
    // every other row out; an over-long status simply overflows its own row
    // rather than being truncated.
    const STATUS_CAP = 52;
    const wStatus = Math.min(STATUS_CAP, Math.max("status".length, ...cells.map((c) => c.status.length)));
    const padTo = (s: string, w: number): string => s.padEnd(w);
    const lines: string[] = [];
    lines.push(`${padTo("agent", wAgent)}  ${padTo("status", wStatus)}  ${padTo("version", wVersion)}  updates via`);
    for (const c of cells) {
        const statusCell = c.status.length > wStatus ? c.status : padTo(c.status, wStatus);
        const body = `${padTo(c.agent, wAgent)}  ${statusCell}  ${padTo(c.version, wVersion)}`;
        lines.push((c.channel === "" ? body : `${body}  ${c.channel}`).replace(/\s+$/, ""));
    }
    return `${lines.join("\n")}\n`;
}

interface PluginUpdateOpts {
    packageName: string;
    resolveProxy?: (url: string) => string | undefined;
    updateTag?: string;
    /** Runs the global self-update check before per-lane reports. The CLI
     *  wires this to checkForUpdate(force); tests omit it to stay offline. */
    globalCheck?: () => Promise<void>;
    log?: (level: "info" | "warn", msg: string) => void;
}

/** `bili plugin update [agent]` — bring every lane's bili presence up to
 *  date, each through its OWN owner (#991 single-writer):
 *  - reference lanes (omp/claude/codex/kimi) need nothing per-lane: they
 *    point at the global install, so only the global copy updates;
 *  - host-managed copies (pi npm entry, opencode DATA-HOME plugin entry) are
 *    never overwritten by bili — the report says which host command upgrades
 *    them (the pi copy's own proxy also self-refreshes through pi's
 *    update channel on its periodic check, #1196). The opencode v2 CACHE copy
 *    is the exception (#1234): bili-owned in place, self-updated by its own
 *    proxy — `plugin update opencode` does NOT run opencode's upgrade, it only
 *    reports that the cache copy manages itself and needs a host reload to activate;
 *  - dsh profile bundles are re-resolved to the latest registry version
 *    through dsh's own plugin channel.
 *  Returns user-facing lines. Network is only touched when a dsh profile
 *  actually depends on bili (version lookup) or globalCheck is provided. */
export async function pluginUpdate(agents: readonly PluginAgent[] | undefined, opts: PluginUpdateOpts): Promise<string[]> {
    const log = opts.log ?? (() => {});
    const lines: string[] = [];
    if (opts.globalCheck) {
        await opts.globalCheck();
        lines.push("global bili copy: update check ran (see log above; it skips copies owned by a host)");
    }
    for (const agent of agents ?? PLUGIN_AGENTS) {
        try {
            lines.push(...await updateLane(agent as PluginAgent, opts, log));
        } catch (err) {
            lines.push(`${agent}: update failed — ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return lines;
}

async function updateLane(agent: PluginAgent, opts: PluginUpdateOpts, log: (level: "info" | "warn", msg: string) => void): Promise<string[]> {
    if (agent === "pi") {
        const list = piPackageStrings(readJson(piSettingsFile()).packages);
        const root = selfPackageRoot();
        // #2850: versioned npm specs (@pinned/@latest) are the same pi-managed
        // copy, not a checkout pointer — route them to the same message.
        if (list.some((p) => /^npm:billion-context(@|$)/.test(p))) {
            return ["pi: the plugin copy is pi-managed (npm:billion-context) — `pi update` upgrades it; bili never overwrites it (#991)"];
        }
        if (list.some((p) => isPiEntry(p, root))) {
            return ["pi: entry points at this checkout — rebuild the checkout (`npm run build`) to pick up changes"];
        }
        return ["pi: not installed"];
    }
    if (agent === "opencode") {
        const file = opencodeTargetFile();
        const { data } = loadOpencodeConfig(file);
        const dir = opencodePluginDir(file);
        if (PLUGIN_KEYS.some((k) => pluginEntries(data, k).some((p) => p === OPENCODE_NPM_ENTRY || OPENCODE_PIN_RE.test(p)))) {
            const root = opencodeCacheCopyRoot();
            const ver = root !== undefined ? pkgVersionAt(root) : undefined;
            const where = root !== undefined ? ` (${root})` : "";
            const v = ver !== undefined ? ` v${ver}` : "";
            return [`opencode: the cache copy is bili-owned and self-updates in place through its own proxy${where}${v} (#1234) — this command does NOT run opencode's upgrade; OpenCode v2 'plugin update' is an extra manual channel, and reload/restart OpenCode after a disk update to activate it`];
        }
        if (PLUGIN_KEYS.some((k) => pluginEntries(data, k).some((p) => p === dir))) {
            // #3976: on 2.x hosts even npm installs use the shim — tell the
            // user which root the shim re-exports before prescribing a fix.
            let target: string | undefined;
            try {
                const m = /from\s+"([^"]+)"/.exec(fs.readFileSync(path.join(dir, "index.js"), "utf8"));
                if (m) target = m[1];
            } catch {}
            if (target !== undefined && isNpmInstallForm(target)) {
                const ver = pkgVersionAt(path.dirname(path.dirname(path.dirname(target))));
                const v = ver !== undefined ? ` v${ver}` : "";
                return [`opencode: the shim points at the npm install${v} (#3976) — it self-updates in place through its own proxy; reload/restart OpenCode after a disk update to activate it`];
            }
            return ["opencode: plugin points at this checkout — rebuild the checkout (`npm run build`) to pick up changes"];
        }
        return ["opencode: not installed"];
    }
    if (agent === "dsh") {
        let dirs: string[];
        try {
            dirs = dshProfileDirs();
        } catch {
            return ["dsh: never initialized on this machine — nothing to update"];
        }
        const targets = dirs.filter((dir) => dshProfileDependsOnBili(dir));
        if (targets.length === 0) return ["dsh: no profile depends on billion-context — nothing to update"];
        const latest = await fetchRegistryVersion(opts, opts.packageName);
        if (!latest) return ["dsh: could not resolve the latest version from npm — leaving profile bundles alone"];
        const before = targets.length;
        const { refreshed, failed } = await refreshDshProfileBundles(latest, log);
        if (failed === 0) {
            // #2192: a clean manual run is evidence the lane works — disarm
            // its cooldown immediately instead of letting the automatic channel
            // wait out the window (up to 6 h).
            await clearOwnerLaneBackoff("dsh-profile", latest);
        }
        return [`dsh: ${refreshed}/${before} profile bundle(s) refreshed to ${latest} through dsh's plugin channel${failed > 0 ? ` (${failed} failed)` : ""} (see log for per-profile results)`];
    }
    if (agent === "hermes") {
        if (hermesStatus() !== "installed") return ["hermes: not installed — nothing to update"];
        hermesInstallCore();
        return [`hermes: re-copied the plugin into ${hermesPluginDir()} (bili ${selfVersion()}) — restart hermes to pick it up`];
    }
    const via = UPDATE_CHANNEL[agent];
    return [`${agent}: the plugin entry follows the global bili install — it updates together with it (${via})`];
}
