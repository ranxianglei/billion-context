#!/usr/bin/env node
/**
 * `bili` — billion-context proxy CLI.
 *
 * Usage:
 *   bili                          start the proxy (default command)
 *   bili start                    start the proxy (explicit)
 *   bili start --port 9000        override listen port
 *   bili start --host 0.0.0.0     override listen host
 *   bili start --debug            verbose logging
 *   bili start -c NAME            named config: <configDir>/NAME.json
 *                                  (NAME "billion-context" = the default file;
 *                                  per-model test configs need no env vars)
 *   bili start --config FILE      path to config file (default: XDG)
 *   bili start --passthrough      forward without compression
 *   bili pi/codex/claude/omp [args]   start a proxy + launch a client via cert-MITM
 *   bili -i pi                     launch pi on the IN-PROCESS engine (≡ bili pi-inline)
 *   bili -s pi                     force the proxy posture: spawn/attach, never inline
 *   bili export [id] [--full]     export a persisted session as a handoff doc
 *                                  (--jsonl: deterministic JSONL dump #2671)
 *   bili acp-cache diff <dir>     attribute cache breaks from ACP_DUMP_BODY dumps
 *   bili sessions ls|rm|archive|restore [id]   manage persisted sessions
 *   bili storage gc [--days N]    run the storage sweep now (--dry-run plans only)
 *   bili storage backup [--keep N]             consistent index.db snapshot (+retention)
 *   bili storage repair [--from <backup.db>]   restore from backup / salvage no-backup
 *   bili pack install <spec>      install a custom compress prompt pack from npm (#5319)
 *   bili test pi                  non-polluting pi smoke test
 *   bili --version
 *   bili --help
 *
 * Flags override values from the config file / env. See README §Configuration
 * for the full config-file schema (which also supports `debug`, `port`, etc.
 * — flags are just convenient overrides).
 */
import { loadOptions, ensureConfigTemplate } from "./config.js";
import path from "node:path";
import { execFile } from "node:child_process";
import { startServer, restartForceCloseOf } from "./server.js";
import { serveStartupFailurePage } from "./startup-failure-page.js";
import { ensureSqliteEngine } from "./storage/engine-bootstrap.js";
import { recordEngineBootstrap } from "./storage/runtime-status.js";
import { configFile as defaultConfigFile, checkNamedConfigRef } from "./paths.js";
import { log as loggerLog } from "./logger.js";
import { createAutoRestartHandler } from "./restart.js";
import { checkForUpdate, forceInstallVersion, findInstallDir, readDiskVersion, startAutoUpdate } from "./update.js";
import { clearPin, formatPinUntil, parsePinDuration, readPin, resolvePinState, writePin } from "./update-pin.js";
import { childEnv, DEFAULT_INSTALL_PIN_DURATION, installFromRef, installStatus, resolveInstallRef } from "./install-ref.js";
import { registerUpdateActions } from "./server/update-actions.js";
import { startAdvisoryWatcher, getAdvisoryState, advisoryDeferring, advisoryBlocksVersion, advisoryAwaitingFirstCheck } from "./advisory.js";
import { startReleaseNotesWatcher } from "./update-notes.js";
import { startRemoteNoticesWatcher } from "./remote-notices.js";
import { hydrateNoticeReceipts } from "./notice-store.js";
import { hydrateHostPluginDismissals } from "./host-plugin-notice.js";
import { hydrateResignPending } from "./apig-resign.js";
import { hydrateRolloutIdentity } from "./rollout.js";
import { hydrateAffinityUnified } from "./affinity-persist.js";
import { resolveProxy } from "./upstream-proxy.js";
import { runMcpStdio } from "./mcp.js";
import { PLUGIN_AGENTS, codexInstallWithService, codexRemoveWithService, isPluginAgent, pluginInstall, pluginRemove, pluginStatusAll, pluginUpdate, renderPluginList, warnActivePluginSessions, type LaneInstallSpec, type PluginAgent } from "./plugin-install.js";
import { applyProfileHome, materializeGitCopy, materializeVersionCopy, opencodeSlotDir, parseLaneSpec } from "./plugin-spec.js";
import { disableProxyService, enableProxyService, installProxyService, proxyServiceStatus, removeProxyService, restartProxyService } from "./proxy-service/service.js";
import { runLaunch, runTestPi, isLaunchClient, type ClientName } from "./launcher.js";
import { exportSession } from "./export.js";
import { runSessionsCommand, runStorageGcCommand } from "./storage-maintenance.js";
import { runStorageBackupCommand, runStorageRepairCommand } from "./storage-backup-repair.js";
import { installPackFromNpm, removePackFile } from "./pack-install.js";
import { listResolvedPacks } from "./compress-settings.js";
import { renderJson, renderText, runDiff } from "./acp-cache-diff.js";
import { fixDshLedgers, renderDoctorReport, renderLedgerFixReport, runDoctor } from "./doctor.js";
import { VERSION, PACKAGE_NAME, BUILD_COMMIT, BUILD_INFO, buildLine, describeChannel } from "./version.js";

const HELP = `bili ${VERSION} — billion-context proxy

Usage:
  bili [start] [options]           start the proxy (default: reads ${defaultConfigFile()})
  bili pi [opts --] [args]         start a proxy + launch pi against it (cert-MITM)
  bili pi-test [opts --] [args]    like bili pi but injects --no-extensions (clean test)
  bili pi-inline [opts --] [args]  launch pi on the in-process engine — no proxy at all (BILI_PI_INLINE)
  bili opencode-inline [opts --] [args]  launch opencode on the in-process engine — no proxy at all (BILI_OPENCODE_INLINE)
  bili dsh-inline [opts --] [args]   launch dsh on the in-process engine — no proxy at all (BILI_DSH_INLINE)
  bili codex [opts --] [args]      start a proxy + launch codex against it (cert-MITM)
  bili claude [opts --] [args]     start a proxy + launch claude against it (cert-MITM)
  bili omp [opts --] [args]        start a proxy + launch omp against it (cert-MITM)
  bili opencode [opts --] [args]   start a proxy + launch opencode against it (cert-MITM)
  bili hermes [opts --] [args]     start a proxy + launch hermes-agent against it (/bili/ rewrite)
  bili dsh [opts --] [args]        start a proxy + launch deepseek-harness against it (/bili/ rewrite)
  bili codebuddy [opts --] [args]  start a proxy + launch codebuddy against it (/bili/ rewrite)
  bili qoder [opts --] [args]      start a proxy + launch qoder against it (cert-MITM)
  bili trae [opts --] [args]       start a proxy + launch Trae CLI against it (cert-MITM)
  bili jcode [opts --] [args]      start a proxy + launch jcode against it (cert-MITM)
  bili kimi [opts --] [args]       start a proxy + launch Kimi Code against it (cert-MITM)
  bili gemini [opts --] [args]     start a proxy + launch Gemini CLI against it (GOOGLE_GEMINI_BASE_URL /bili/ rewrite)
  bili iflow [opts --] [args]      start a proxy + launch iFlow CLI against it (IFLOW_BASE_URL /bili/ rewrite)
  bili qwen [opts --] [args]       start a proxy + launch Qwen Code against it (cert-MITM)
  bili antigravity [opts --] [args] start a proxy + launch Antigravity CLI (agy) against it (CLOUD_CODE_URL /bili/ rewrite)
  bili mcode [opts --] [args]      start a proxy + launch MiniMax Code against it (cert-MITM)
  bili aider [opts --] [args]      start a proxy + launch aider against it (cert-MITM)
  bili copilot [opts --] [args]    start a proxy + launch Copilot CLI against it (cert-MITM)
  bili kiro [opts --] [args]       start a proxy + launch Kiro CLI (kiro-cli) against it (cert-MITM)
  bili amp [opts --] [args]        start a proxy + launch Amp against it (cert-MITM)
  bili crush [opts --] [args]      start a proxy + launch Crush against it (cert-MITM)
  bili zed [opts --] [args]        start a proxy + launch the Zed editor against it (cert-MITM)
  bili goose [opts --] [args]      start a proxy + launch Goose against it (base-URL redirect)
  bili test pi                     non-polluting pi smoke test through the proxy
  bili export [session] [--full]   list sessions / export one as a Markdown handoff
                                    (--full includes original messages; --output FILE;
                                    --jsonl renders a deterministic JSONL dump from the
                                    unified tables, falling back to the legacy tail)
  bili sessions ls                  list persisted sessions: id, label, size (decoded
                                    bytes), last-updated, storage status (active/archived)
  bili sessions rm <id>             delete one session outright — files + index.db rows,
                                    shared-content refs released; VACUUMs afterwards
                                    (--no-vacuum skips the shrink)
  bili sessions archive <id>        move one session out of index.db into the single
                                    append-only archive log (rows swept, restorable)
   bili sessions restore <id>        bring an archived session back into index.db
   bili sessions foreign-blocks      list fold blocks whose covered messages never
                                     belonged to their session's transcript (dry-run;
                                     --apply reversibly archives them, --restore
                                     <sid>:<bid> brings one back). Catches legacy
                                     cross-session fold blocks that linger after upgrade
   bili storage gc                   run the storage sweep now (#3911): archive sessions
                                    older than storage.archiveAfterDays (default 365),
                                    release unreferenced content, shrink index.db
                                    (--days N overrides the age; --vacuum full|incremental;
                                    prints the sweep plan first, --dry-run stops there)
  bili storage backup               online-consistent index.db snapshot into <sessions>/backups/
                                    (VACUUM INTO; verified with quick_check; --keep N retention,
                                    default 3) — safe while the proxy runs
  bili storage repair [--from f.db] restore a proven index.db from a backup (verified,
                                    broken file quarantined in place), or WITHOUT --from
                                    salvage the corrupt file row-by-row into a fresh schema
                                    (requires the proxy stopped)
  bili pack install <npm-spec>     npm-install a custom compress prompt pack
  bili pack list / remove <name>   list resolvable packs / delete a local pack file
                                   (--project targets ./.billion-context/packs/ instead;
                                    install also accepts --force to replace an existing pack)
  bili acp-cache diff <dir>        offline prefix-diff attribution over ACP_DUMP_BODY
                                   dumps: pairs adjacent requests per session and classifies
                                   each (pure-append / mid-stream-rewrite / prefix-stable-miss);
                                   --json machine output, --log FILE correlates [acp-usage]
                                   lines (default <dir>/bili.log), --no-log skips, --session SID filters
  bili update [version] [--force]  check for & install a newer version now — or
                                   install an EXACT published version (master temp
                                   builds included); an explicit install clears a
                                   pin; --force reinstalls even the exact version
                                   you are already on (repair a broken install)
  bili pin [duration]              hold the installed version: auto-upgrade keeps
                                   checking & reporting but never installs; duration
                                   1h/12h/1d/7d/forever (default forever); no arg =
                                   show pin status
  bili unpin                       release the pin now (same as: bili pin --clear)
  bili install [ref] [duration]    install from GitHub source (NOT the npm
                                   registry): shallow-clone + build + install.
                                   ref = branch/tag, PR number, PR URL, or the
                                   repo URL (https://github.com/ranxianglei/
                                   billion-context = the default branch); only
                                   the canonical repo is accepted. Auto-pins
                                   the result (default ${DEFAULT_INSTALL_PIN_DURATION}) so
                                   auto-upgrade stays check-only; --force rebuilds
                                   even when that ref is already installed —
                                   bili install status shows what is installed
                                   from where (npm registry installs: bili update)
  bili doctor                      audit every install lane: versions, owners,
                                    freshness vs registry, running proxy processes
                                    (read-only; --json for machine-readable output);
                                    --fix converges drifted dsh-profile ledgers
                                    (manifest/lockfile/copy) to the on-disk copy
                                    and prints every change it makes
  bili plugin install <agent>      install the thin plugin into a host (pi/omp/
                                    claude/codex/opencode/dsh/kimi; original backed up once)
                                    --with-mcp (opencode only) also adds the mcp.bili
                                    MCP face; default is the native plugin tools only
                                    [spec] (opencode/pi/dsh only) pins WHICH version
                                    the lane loads: 0.1.218 (npm) or a git ref like
                                    \`bili install\` (branch/tag, PR number, pr/N,
                                    40-hex sha, #branch, or the canonical repo URL
                                    = default branch); --force rebuilds/re-copies
                                    even when up to date; --home <dir> targets another
                                    local host profile (e.g. the opencode2 wrapper dir)
  bili plugin remove <agent>       remove it again
  bili plugin update [agent]      update each lane's bili presence through its
                                    own owner (#991): reference lanes follow the
                                    global install, dsh bundles refresh through
                                    dsh's channel, host-owned copies are pointed
                                    at their host's updater — never overwritten
  bili plugin list                 show install status + installed (on-disk) version for every host
  bili service install|status|restart|enable|disable|remove
                                     manage the per-user logon proxy task (Windows Task
                                     Scheduler / systemd --user)
  bili mcp                         run the bili MCP server standalone (stdio)
  bili plugin-register <id>        pre-bind a conversation to the plugin mode
                                    (--origin URL, --agent name)
  bili --version                   print version, build time, and where this
                                   install came from (npm registry / git source /
                                   local build)
  bili --help                      show this help

Launcher (bili pi / bili codex / bili claude / bili omp / bili opencode / bili hermes / bili dsh / bili codebuddy / bili qoder / bili trae / bili jcode / bili kimi / bili gemini / bili iflow / bili qwen / bili antigravity / bili mcode / bili aider / bili copilot / bili amp / bili crush / bili zed / bili goose / bili kiro):
  Brings up a proxy on an independent port (a fresh instance every launch), then runs the client pointed at it via HTTPS_PROXY + the proxy's
  MITM CA — no config-file edits. Discovered HTTPS upstream domains are
  auto-whitelisted for MITM so the proxy TLS-terminates exactly the hosts the
  client uses; HTTP / localhost providers go direct. pi/claude/qoder trust the CA
  via NODE_EXTRA_CA_CERTS, codex/trae/jcode/aider/copilot/amp/crush/zed via SSL_CERT_FILE, kiro via both
  (aider also REQUESTS_CA_BUNDLE). Goose trusts neither (rustls), so it is redirected per-endpoint instead. Proxy killed on client exit.
  bili flags (-F, --mitm-domain, --port, ...) must precede the client name;
  everything after the client name is passed through to the client.
    bili pi                               # launch pi through the proxy
    bili pi -- print "hi"                 # args after the client are passed through
    bili pi-test                          # pi through the proxy with extensions off (proxy owns compression)
    bili pi-inline                        # pi with the in-process engine — no proxy, no MITM certs
    bili opencode-inline                  # opencode with the in-process engine — no proxy, no MITM certs
    bili codex                            # launch codex through the proxy
    bili claude                           # launch claude through the proxy
    bili omp                              # launch omp through the proxy (pi-based; /bili/ rewrite)
    bili hermes                           # launch hermes-agent through the proxy (/bili/ rewrite of ~/.hermes/config.yaml)
    bili dsh --profile web "task"         # launch deepseek-harness through the proxy (/bili/ rewrite of ~/.dsh/settings.yaml)
    bili codebuddy                        # launch codebuddy through the proxy (CODEBUDDY_BASE_URL /bili/ rewrite)
    bili qoder                            # launch qoder through the proxy (cert-MITM; model endpoint is hardcoded https, so no /bili/ rewrite)
    bili trae                             # launch Trae CLI through the proxy (cert-MITM; model host via TRAE_CLI_API_HOST or --mitm-domain)
    bili jcode                            # launch jcode through the proxy (cert-MITM; zai leg whitelisted by default)
    bili kimi                             # launch Kimi Code through the proxy (cert-MITM; provider/model hosts from ~/.kimi-code/config.toml or the managed OAuth endpoints)
    bili gemini                           # launch Gemini CLI through the proxy (GOOGLE_GEMINI_BASE_URL /bili/ rewrite; API-key & gateway auth)
    bili iflow                            # launch iFlow CLI through the proxy (IFLOW_BASE_URL /bili/ rewrite of apis.iflow.cn/v1)
    bili qwen                             # launch Qwen Code through the proxy (cert-MITM; DashScope/Qwen gateways whitelisted by default, custom relays via --mitm-domain)
    bili antigravity                      # launch Antigravity CLI (agy) through the proxy (CLOUD_CODE_URL /bili/ rewrite of daily-cloudcode-pa.googleapis.com — real default upstream, #3129)
    bili mcode                            # launch MiniMax Code through the proxy (cert-MITM; provider hosts from ~/.minimax*/config.yaml or the official agent.minimax.* endpoints)
    bili aider                            # launch aider through the proxy (cert-MITM; endpoint from OPENAI_API_BASE/--openai-api-base/.aider.conf.yml or api.openai.com+api.anthropic.com by default)
    bili copilot                          # launch Copilot CLI through the proxy (cert-MITM; api.githubcopilot.com + plan subdomains whitelisted by default)
    bili kiro                             # launch Kiro CLI through the proxy (cert-MITM; runtime.<region>.kiro.dev model gateways whitelisted; developer/system roles re-voiced as user)
    bili amp                              # launch Amp through the proxy (cert-MITM; ampcode.com whitelisted by default)
    bili crush                            # launch Crush through the proxy (cert-MITM; api.anthropic.com/api.openai.com/openrouter.ai + crush.json base_urls whitelisted)
    bili zed                              # launch the Zed editor through the proxy (cert-MITM; built-in provider hosts + settings.json api_urls whitelisted; Linux TLS env)
    bili goose                            # launch Goose through the proxy (openai/anthropic legs via *_HOST envs, custom providers via a regenerated config overlay — real config untouched)
    bili test pi                          # quick end-to-end check of the pi path
    bili --mitm-domain api.foo.com pi     # add a domain to the MITM whitelist (flags precede the client)
    bili -F http://127.0.0.1:7897 codex   # route bili's upstream through a proxy (gost-style -F)

Options (override config file / env):
  -i, --inline                     run the client's compression IN-PROCESS (pi/opencode/dsh;
                                   same as "bili <client>-inline"; must precede the client name)
  -s, --server                     force the proxy posture — spawn/attach, never inline
                                   (pi/opencode/dsh; overrides an inherited BILI_*_INLINE=1)
  -F <url>                         upstream proxy to forward through (gost-style;
                                   http://host:port; must precede the client name)
  --port <N>                       listen port (start: 8787; launcher default: random free port)
  --host <ADDR>                    listen host (default 127.0.0.1)
  --mitm-domain <domain>           extra MITM domain (repeatable; launcher only)
  -c, --config <NAME|FILE>         config to use (default: XDG location); a bare NAME
                                   selects <configDir>/NAME.json ("billion-context"
                                   = billion-context.json), so per-model test configs
                                   need no BILI_CONFIG_FILE env
  --debug                          verbose logging
  --passthrough                    forward without compression
  --no-passthrough                 force compression on (overrides config)
  --no-auto-update                 disable background self-update this run
  --auto-restart-on-update         self-restart when a newer version is already installed on disk (default off)

Config: ${defaultConfigFile()}
  Set port/host/debug/providers/compress/autoUpdate there. See README §Configuration.
  Env vars (ACP_*, BILI_*) also work and override the file; CLI flags win.

Docs: https://github.com/ranxianglei/billion-context
`;

type Parsed = {
    command: "start" | "update" | "pin" | "unpin" | "install" | "doctor" | "help" | "version" | "launch" | "test" | "export" | "service" | "plugin-register" | "mcp" | "plugin" | "acp-cache" | "sessions" | "storage" | "pack";
    client?: ClientName;
    clientArgs: string[];
    mitmDomains: string[];
    overrides: Record<string, string | undefined>;
    updateVersion?: string;
    /** --force on `update`: reinstall even when the exact version is already on disk. */
    updateForce?: boolean;
    pinDuration?: string;
    pinClear?: boolean;
    installRef?: string;
    installDuration?: string;
    installStatusCmd?: boolean;
    /** --force on `install`: rebuild even when ref@sha is already installed. */
    installForce?: boolean;
    exportSelector?: string;
    exportOutput?: string;
    exportFull?: boolean;
    exportJsonl?: boolean;
    registerConversationId?: string;
    pluginAction?: "install" | "remove" | "update" | "list";
    serviceAction?: "install" | "status" | "restart" | "enable" | "disable" | "remove";
    pluginAgent?: PluginAgent;
    pluginWithMcp?: boolean;
    /** Spec for `bili plugin install <agent> [spec]` (raw user string). */
    pluginSpec?: string;
    /** --force consumed by `bili plugin install`: force rebuild/re-copy. */
    pluginForce?: boolean;
    /** --home <dir>: target an alternate host profile dir (opencode2 wrapper layout). */
    pluginHome?: string;
    packAction?: "install" | "remove" | "list";
    packSpec?: string;
    packProject?: boolean;
    packForce?: boolean;
    acpCacheDir?: string;
    acpCacheLog?: string;
    acpCacheNoLog?: boolean;
    acpCacheSession?: string;
    sessionsSub?: "ls" | "rm" | "archive" | "restore" | "foreign-blocks";
    sessionsTarget?: string;
    sessionsNoVacuum?: boolean;
    sessionsApply?: boolean;
    sessionsRestoreTarget?: string;
    storageDays?: number;
    storageVacuum?: "full" | "incremental";
    storageDryRun?: boolean;
    storageSub?: "gc" | "backup" | "repair";
    storageKeep?: number;
    storageFrom?: string;
    jsonOutput?: boolean;
    doctorJson?: boolean;
    doctorFix?: boolean;
};

export function parseArgs(argv: string[]): Parsed {
    const overrides: Record<string, string | undefined> = {};
    let command: Parsed["command"] = "start";
    const positional: string[] = [];
    let client: ClientName | undefined;
    let clientArgs: string[] = [];
    let posture: "inline" | "server" | undefined;
    const mitmDomains: string[] = [];
    let exportSelector: string | undefined;
    let registerConversationId: string | undefined;
    let exportOutput: string | undefined;
    let exportFull = false;
    let exportJsonl = false;
    let pluginAction: Parsed["pluginAction"];
    let pluginAgent: Parsed["pluginAgent"];
    let pluginWithMcp = false;
    let pluginSpec: string | undefined;
    let pluginForce = false;
    let pluginHome: string | undefined;
    let serviceAction: Parsed["serviceAction"];
    let packAction: Parsed["packAction"];
    let packSpec: string | undefined;
    let packProject = false;
    let packForce = false;
    let acpCacheDir: string | undefined;
    let acpCacheLog: string | undefined;
    let acpCacheNoLog = false;
    let acpCacheSession: string | undefined;
    let sessionsSub: Parsed["sessionsSub"];
    let sessionsTarget: string | undefined;
    let sessionsNoVacuum = false;
    let sessionsApply = false;
    let sessionsRestoreTarget: string | undefined;
    let storageDays: number | undefined;
    let storageVacuum: Parsed["storageVacuum"];
    let storageDryRun = false;
    let storageSub: Parsed["storageSub"];
    let storageKeep: number | undefined;
    let storageFrom: string | undefined;
    let jsonOutput = false;
    let doctorJson = false;
    let updateVersion: string | undefined;
    let updateForce = false;
    let installForce = false;
    let commandForce = false;
    let pinDuration: string | undefined;
    let pinClear = false;
    let installRef: string | undefined;
    let installDuration: string | undefined;
    let installStatusCmd = false;
    let doctorFix = false;

    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]!;
        if (!client && positional.length === 0 && isLaunchClient(a)) {
            client = a;
            const rest = argv.slice(i + 1);
            // Consume a leading "--" separator (documented form: `bili <client> [opts --] [args]`)
            // so it is never forwarded to the client (clap-style parsers treat everything
            // after "--" as positionals).
            clientArgs = rest[0] === "--" ? rest.slice(1) : rest;
            break;
        }
        switch (a) {
            case "--help":
            case "-h":
                command = "help";
                break;
            case "--version":
            case "-V":
                command = "version";
                break;
            case "-i":
            case "--inline":
                if (posture === "server") {
                    console.error("bili: -i/--inline and -s/--server are mutually exclusive — pick one");
                    process.exit(2);
                }
                posture = "inline";
                break;
            case "-s":
            case "--server":
                if (posture === "inline") {
                    console.error("bili: -i/--inline and -s/--server are mutually exclusive — pick one");
                    process.exit(2);
                }
                posture = "server";
                break;
            case "--debug":
                overrides.ACP_DEBUG = "1";
                break;
            case "--no-auto-update":
                overrides.ACP_AUTO_UPDATE = "0";
                break;
            case "--clear":
                pinClear = true;
                break;
            case "--force":
                // Sets BOTH consumers — a second `case "--force"` here would
                // be dead code (first match wins) and silently break
                // `bili pack install --force` (#6805 review).
                commandForce = true;
                packForce = true;
                break;
            case "--auto-restart-on-update":
                overrides.ACP_AUTO_RESTART_ON_UPDATE = "1";
                break;
            case "--passthrough":
                overrides.ACP_PASSTHROUGH = "1";
                break;
            case "--no-passthrough":
                overrides.ACP_PASSTHROUGH = "0";
                break;
            case "--mitm-domain": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                mitmDomains.push(val);
                break;
            }
            case "--full":
                exportFull = true;
                break;
            case "--jsonl":
                exportJsonl = true;
                break;
            case "--output": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                exportOutput = val;
                break;
            }
            case "--with-mcp":
                pluginWithMcp = true;
                break;
            case "--home": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                pluginHome = val;
                break;
            }
            case "--project":
                packProject = true;
                break;
            case "--json":
                jsonOutput = true;
                doctorJson = true;
                break;
            case "--fix":
                doctorFix = true;
                break;
            case "--no-vacuum":
                sessionsNoVacuum = true;
                break;
            case "--apply":
                sessionsApply = true;
                break;
            case "--restore": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value (<sessionId>:<blockId>)`);
                    process.exit(2);
                }
                sessionsRestoreTarget = val;
                break;
            }
            case "--dry-run":
                storageDryRun = true;
                break;
            case "--days": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                const n = Number(val);
                if (!Number.isInteger(n) || n < 0) {
                    console.error(`bili: --days expects a non-negative integer (got "${val}")`);
                    process.exit(2);
                }
                storageDays = n;
                break;
            }
            case "--vacuum": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                if (val !== "full" && val !== "incremental") {
                    console.error(`bili: --vacuum expects full or incremental (got "${val}")`);
                    process.exit(2);
                }
                storageVacuum = val as "full" | "incremental";
                break;
            }
            case "--keep": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                const n = Number(val);
                if (!Number.isInteger(n) || n < 1) {
                    console.error(`bili: --keep expects a positive integer (got "${val}")`);
                    process.exit(2);
                }
                storageKeep = n;
                break;
            }
            case "--from": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value (<backup.db>)`);
                    process.exit(2);
                }
                storageFrom = val;
                break;
            }
            case "--no-log":
                acpCacheNoLog = true;
                break;
            case "--log": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                acpCacheLog = val;
                break;
            }
            case "--session": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                acpCacheSession = val;
                break;
            }
            case "-F":
            case "-c":
            case "--port":
            case "--host":
            case "--config":
            case "--origin":
            case "--agent":
            case "--bin": {
                const val = argv[++i];
                if (val === undefined || val.length === 0) {
                    console.error(`bili: ${a} requires a non-empty value`);
                    process.exit(2);
                }
                if (a === "--port") overrides.ACP_PORT = val;
                else if (a === "--host") overrides.ACP_HOST = val;
                else if (a === "--config" || a === "-c") overrides.BILI_CONFIG_FILE = val;
                else if (a === "--origin") overrides.BILI_MCP_PROXY = val;
                else if (a === "--bin") process.env.BILI_CLIENT_BIN = val;
                else if (a === "-F") overrides.BILI_UPSTREAM_PROXY = val;
                else overrides.BILI_PLUGIN_AGENT = val;
                break;
            }
            default:
                if (a.startsWith("--")) {
                    // Allow --port=9000 form.
                    const eq = a.indexOf("=");
                    if (eq > 0) {
                        argv.splice(i, 1, a.slice(0, eq), a.slice(eq + 1));
                        i--;
                        break;
                    }
                    console.error(`bili: unknown option ${a}`);
                    process.exit(2);
                }
                positional.push(a);
        }
    }

    // First positional (if any) is the command. "start" | "update" | "test"
    // are recognized; an unknown command is an error.
    const informational = command === "help" || command === "version";
    if (!informational && client) {
        command = "launch";
    } else if (!informational && positional.length > 0) {
        const cmd = positional[0]!;
        if (cmd === "start") {
            command = "start";
        } else if (cmd === "update") {
            command = "update";
            if (commandForce) updateForce = true;
            for (const p of positional.slice(1)) {
                if (p === "--force") { updateForce = true; continue; }
                if (p.startsWith("-")) { console.error(`bili: unknown option ${p} (update takes [version] [--force])`); process.exit(2); }
                if (updateVersion !== undefined) { console.error("bili: update takes at most one version"); process.exit(2); }
                updateVersion = p;
            }
        } else if (cmd === "pin" || cmd === "unpin") {
            command = cmd;
            if (cmd === "pin") pinDuration = positional[1];
        } else if (cmd === "install") {
            command = "install";
            if (commandForce) installForce = true;
            for (const p of positional.slice(1)) {
                if (p === "--force") { installForce = true; continue; }
                if (p.startsWith("-")) { console.error(`bili: unknown option ${p} (install takes [ref] [duration] [--force] | status)`); process.exit(2); }
                if (p === "status") { installStatusCmd = true; continue; }
                if (installRef === undefined) { installRef = p; continue; }
                if (installDuration === undefined) { installDuration = p; continue; }
                console.error("bili: install takes at most a ref and a duration"); process.exit(2);
            }
        } else if (cmd === "doctor") {
            command = "doctor";
        } else if (cmd === "export") {
            command = "export";
            exportSelector = positional[1];
        } else if (cmd === "service") {
            command = "service";
            const action = positional[1];
            if (action === "install" || action === "status" || action === "restart" || action === "enable" || action === "disable" || action === "remove") {
                serviceAction = action;
            } else {
                console.error(`bili service: unknown action "${action ?? ""}" (try "bili service install|status|restart|enable|disable|remove")`);
                process.exit(2);
            }
        } else if (cmd === "plugin-register") {
            command = "plugin-register";
            registerConversationId = positional[1];
        } else if (cmd === "mcp") {
            command = "mcp";
        } else if (cmd === "plugin") {
            command = "plugin";
            const action = positional[1];
            if (action === "install" || action === "remove" || action === "update" || action === "list") {
                pluginAction = action;
            } else {
                console.error(`bili plugin: unknown action "${action ?? ""}" (try "bili plugin install|remove|update|list <agent>")`);
                process.exit(2);
            }
            const agent = positional[2];
            if (agent !== undefined) {
                if (!isPluginAgent(agent)) {
                    console.error(`bili plugin: unknown agent "${agent}" (try one of: ${PLUGIN_AGENTS.join(", ")})`);
                    process.exit(2);
                }
                pluginAgent = agent;
            }
            const specArg = positional[3];
            if (specArg !== undefined) {
                if (pluginAction !== "install") {
                    console.error(`bili plugin ${pluginAction}: takes no spec (only "install" does: bili plugin install <agent> [spec])`);
                    process.exit(2);
                }
                try {
                    parseLaneSpec(specArg);
                } catch (error) {
                    console.error(`bili plugin install: ${error instanceof Error ? error.message : String(error)}`);
                    process.exit(2);
                }
                pluginSpec = specArg;
            }
            if (pluginHome !== undefined && pluginAction !== "install") {
                console.error("bili plugin --home: only valid with 'install' (bili plugin install <agent> [spec] --home <dir>)");
                process.exit(2);
            }
            if (pluginAction !== "list" && pluginAction !== "update" && pluginAgent === undefined) {
                console.error(`bili plugin ${pluginAction}: agent is required (try one of: ${PLUGIN_AGENTS.join(", ")})`);
                process.exit(2);
            }
        } else if (cmd === "test") {
            const target = positional[1];
            if (target && isLaunchClient(target)) {
                command = "test";
                client = target;
            } else {
                console.error(`bili test: unknown client "${target ?? ""}" (try "bili test pi")`);
                process.exit(2);
            }
        } else if (cmd === "acp-cache") {
            command = "acp-cache";
            const action = positional[1];
            if (action !== "diff") {
                console.error(`bili acp-cache: unknown action "${action ?? ""}" (try "bili acp-cache diff <dump-dir>")`);
                process.exit(2);
            }
            acpCacheDir = positional[2];
            if (!acpCacheDir) {
                console.error("bili acp-cache diff: dump-dir is required");
                process.exit(2);
            }
        } else if (cmd === "sessions") {
            command = "sessions";
            const sub = positional[1];
            if (sub === "ls" || sub === "foreign-blocks") {
                sessionsSub = sub;
            } else if (sub === "rm" || sub === "archive" || sub === "restore") {
                sessionsSub = sub;
                sessionsTarget = positional[2];
                if (sessionsTarget === undefined) {
                    console.error(`bili sessions ${sub}: <id> is required (try "bili sessions ${sub} <session-id>")`);
                    process.exit(2);
                }
            } else {
                console.error(`bili sessions: unknown action "${sub ?? ""}" (try "bili sessions ls|rm|archive|restore|foreign-blocks")`);
                process.exit(2);
            }
        } else if (cmd === "pack" || cmd === "packs") {
            command = "pack";
            const action = positional[1];
            if (action !== "install" && action !== "remove" && action !== "list") {
                console.error(`bili pack: unknown action "${action ?? ""}" (try "bili pack install <npm-spec> | remove <name> | list")`);
                process.exit(2);
            }
            packAction = action;
            const arg = positional[2];
            if (packAction !== "list" && arg === undefined) {
                console.error(`bili pack ${packAction}: <${packAction === "install" ? "npm-spec" : "name"}> is required`);
                process.exit(2);
            }
            packSpec = arg;
        } else if (cmd === "storage") {
            command = "storage";
            const sub = positional[1];
            // A bare `bili storage` stays an error (the existing contract,
            // pinned by cli-parseargs): gc archives real sessions, so no
            // action may be the silent default.
            if (sub !== "gc" && sub !== "backup" && sub !== "repair") {
                console.error(`bili storage: unknown action "${sub ?? ""}" (try "bili storage gc|backup|repair")`);
                process.exit(2);
            }
            storageSub = sub as Parsed["storageSub"];
        } else {
            console.error(`bili: unknown command "${cmd}" (try "bili --help")`);
            process.exit(2);
        }
    }
    if (pinClear && command !== "pin" && command !== "unpin") {
        console.error("bili: --clear only applies to `bili pin`");
        process.exit(2);
    }

    // -i/-s posture flags (#5428): translate onto the existing lanes so the
    // launcher needs no new plumbing — `-i pi` IS `bili pi-inline` (env scrub
    // + extension preflight + BILI_PI_INLINE=1, no proxy spawned), and
    // `-s pi` pins BILI_PI_INLINE=0 on the child so an inherited/ambient
    // inline env can't flip it while the launcher proxy runs.
    if (posture !== undefined) {
        if (!client) {
            console.error(`bili: ${posture === "inline" ? "-i/--inline" : "-s/--server"} needs a client lane — e.g. \`bili -${posture === "inline" ? "i" : "s"} pi\``);
            process.exit(2);
        }
        const inlineVariant = client === "pi" || client === "pi-inline" ? "pi-inline" : client === "opencode" || client === "opencode-inline" ? "opencode-inline" : client === "dsh" || client === "dsh-inline" ? "dsh-inline" : undefined;
        if (inlineVariant === undefined) {
            console.error(`bili: -i/-s only apply to the pi, opencode and dsh lanes (got "${client}")`);
            process.exit(2);
        }
        if (posture === "inline") {
            client = inlineVariant;
        } else if (client === inlineVariant) {
            console.error(`bili: ${client} IS the inline lane — use \`bili -s ${inlineVariant === "pi-inline" ? "pi" : inlineVariant === "opencode-inline" ? "opencode" : "dsh"}\``);
            process.exit(2);
        } else {
            if (inlineVariant === "pi-inline") overrides.BILI_PI_INLINE = "0";
            else if (inlineVariant === "opencode-inline") overrides.BILI_OPENCODE_INLINE = "0";
            else overrides.BILI_DSH_INLINE = "0";
        }
    }

    if (command === "plugin" && commandForce) pluginForce = true;

    return { command, client, clientArgs, mitmDomains, overrides, updateVersion, updateForce, pinDuration, pinClear, installRef, installDuration, installStatusCmd, installForce, exportSelector, exportOutput, exportFull, exportJsonl, registerConversationId, pluginAction, pluginAgent, pluginWithMcp, pluginSpec, pluginForce, pluginHome, serviceAction, acpCacheDir, acpCacheLog, acpCacheNoLog, acpCacheSession, sessionsSub, sessionsTarget, sessionsNoVacuum, sessionsApply, sessionsRestoreTarget, storageDays, storageVacuum, storageDryRun, storageSub, storageKeep, storageFrom, jsonOutput, doctorJson, doctorFix, packAction, packSpec, packProject, packForce };
}

export async function main(): Promise<void> {
    const { command, client, clientArgs, mitmDomains, overrides, updateVersion, updateForce, pinDuration, pinClear, installRef, installDuration, installStatusCmd, installForce, exportSelector, exportOutput, exportFull, exportJsonl, registerConversationId, pluginAction, pluginAgent, pluginWithMcp, pluginSpec, pluginForce, pluginHome, serviceAction, acpCacheDir, acpCacheLog, acpCacheNoLog, acpCacheSession, sessionsSub, sessionsTarget, sessionsNoVacuum, sessionsApply, sessionsRestoreTarget, storageDays, storageVacuum, storageDryRun, storageSub, storageKeep, storageFrom, jsonOutput, doctorJson, doctorFix, packAction, packSpec, packProject, packForce } = parseArgs(process.argv.slice(2));
    // -c/--config fail-fast: a bare NAME that resolves to a missing
    // <configDir>/NAME.json names the typo + the available siblings instead of
    // silently starting on an empty config (see paths.ts for path behavior).
    const configRef = overrides.BILI_CONFIG_FILE ?? process.env.BILI_CONFIG_FILE;
    if (configRef && command !== "help" && command !== "version") {
        const configErr = checkNamedConfigRef(configRef);
        if (configErr) {
            console.error(configErr);
            process.exit(2);
        }
    }
    if (command === "help") {
        process.stdout.write(HELP);
        return;
    }
    if (command === "version") {
        // "0.1.187 (8f9faf9e)" — the commit identifies the exact build for
        // locally-installed test trees whose semver matches a released version.
        // Lines 2-3 (built / channel) answer "when was this built, and where
        // did it come from (npm / github / local)?" — the first line stays
        // machine-parseable for existing consumers.
        process.stdout.write(`${VERSION} (${BUILD_COMMIT})\n`);
        const built = buildLine(BUILD_INFO);
        if (built) process.stdout.write(`${built}\n`);
        const channel = describeChannel(VERSION, BUILD_INFO, await readPin());
        if (channel) process.stdout.write(`channel ${channel}\n`);
        return;
    }
    if (command === "acp-cache") {
        try {
            const report = await runDiff(acpCacheDir!, { logFile: acpCacheLog, noLog: acpCacheNoLog, session: acpCacheSession });
            process.stdout.write(jsonOutput ? renderJson(report) : renderText(report));
        } catch (error) {
            console.error(`bili acp-cache: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
        }
        return;
    }
    if (command === "plugin-register") {
        const conversationId = registerConversationId?.trim();
        if (!conversationId) {
            console.error('bili plugin-register: conversation id is required (e.g. bili plugin-register "$CLAUDE_SESSION_ID" --origin http://127.0.0.1:8787 --agent claude)');
            process.exit(2);
        }
        const agent = (overrides.BILI_PLUGIN_AGENT ?? process.env.BILI_PLUGIN_AGENT ?? "claude").trim() || "claude";
        const origin = (overrides.BILI_MCP_PROXY ?? process.env.BILI_MCP_PROXY ?? "http://127.0.0.1:8787").replace(/\/$/, "");
        try {
            const res = await fetch(`${origin}/__bili/plugin/register`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ conversationId, agent, identity: true }),
                signal: AbortSignal.timeout(5000),
            });
            const data = (await res.json()) as { ok?: boolean; error?: string };
            if (!res.ok || !data.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
        } catch (error) {
            console.error(`bili plugin-register: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
        }
        return;
    }
    if (command === "mcp") {
        runMcpStdio();
        return;
    }
    if (command === "service") {
        const operations = {
            install: installProxyService,
            status: proxyServiceStatus,
            restart: restartProxyService,
            enable: enableProxyService,
            disable: disableProxyService,
            remove: removeProxyService,
        } as const;
        const result = await operations[serviceAction!]();
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        if (!result.ok) process.exitCode = 1;
        return;
    }
    if (command === "plugin") {
        // Installers read resolveProxyOrigin() (env first) at dispatch time.
        // Apply --origin BEFORE handling the subcommand: the generic env
        // merge further down runs only on the server path, which this
        // branch returns ahead of — without this, a stale ~/.bili/
        // proxy-origin discovery file would silently win over the flag.
        if (overrides.BILI_MCP_PROXY !== undefined) process.env.BILI_MCP_PROXY = overrides.BILI_MCP_PROXY;
        if (pluginAction === "list") {
            process.stdout.write(renderPluginList(pluginStatusAll()));
            return;
        }
        if (pluginAction === "update") {
            // Same updater egress/channel wiring as `bili update` (#609): the
            // dsh lane resolves the latest registry version and the global
            // check downloads through the same proxy decision as model
            // traffic.
            for (const [k, v] of Object.entries(overrides)) {
                if (v !== undefined) process.env[k] = v;
            }
            let updaterResolveProxy: ((url: string) => string | undefined) | undefined;
            let updateTag: string | undefined;
            try {
                const o = loadOptions();
                updaterResolveProxy = (url) => resolveProxy(o.routes, o.proxy, url, o.proxyFallback);
                updateTag = o.updateTag;
            } catch {
                // config unloadable — updater egress goes direct
            }
            try {
                const lines = await pluginUpdate(pluginAgent ? [pluginAgent] : undefined, {
                    packageName: PACKAGE_NAME,
                    resolveProxy: updaterResolveProxy,
                    updateTag,
                    globalCheck: async () => { await checkForUpdate({ packageName: PACKAGE_NAME, currentVersion: VERSION, autoUpdate: true, resolveProxy: updaterResolveProxy, updateTag }, true); },
                    log: (_level, msg) => console.log(msg),
                });
                for (const line of lines) console.log(line);
            } catch (error) {
                console.error(`bili plugin: ${error instanceof Error ? error.message : String(error)}`);
                process.exit(1);
            }
            return;
        }
        if (pluginAction === "install") {
            try {
                if (pluginHome !== undefined) applyProfileHome(pluginHome, process.env);
                if (pluginAgent === "codex" && pluginSpec !== undefined)
                    throw new Error(
                        "codex: per-lane spec is not supported — this lane is PATH-BASED: it loads the dist/ of the ACTIVE global bili install (see #925); run `bili plugin install codex` without a spec",
                    );
                let spec: LaneInstallSpec | undefined;
                if (pluginSpec !== undefined) {
                    const parsed = parseLaneSpec(pluginSpec);
                    const log = (line: string) => console.log(line);
                    if (parsed.kind === "git") {
                        const m = await materializeGitCopy(pluginAgent!, parsed, { force: pluginForce, log });
                        spec = { kind: "git", root: m.root, ref: m.ref ?? parsed.ref, label: parsed.label };
                    } else if (parsed.kind === "version") {
                        // opencode: pre-seed the host cache slot so the pinned
                        // entry loads with no network hop. pi/dsh fetch the
                        // pinned npm spec themselves through their own channel.
                        if (pluginAgent === "opencode") {
                            const slot = opencodeSlotDir(parsed.value);
                            const m = await materializeVersionCopy("opencode", parsed.value, path.join(slot, "node_modules", "billion-context"), { force: pluginForce, log });
                            log(`opencode: host cache slot ${slot} prepared (v${m.version}) — OpenCode loads it without a network hop`);
                        }
                        spec = { kind: "version", value: parsed.value };
                    }
                }
                console.log(
                    pluginAgent === "codex"
                        ? await codexInstallWithService()
                        : pluginInstall(pluginAgent!, { withMcp: pluginWithMcp, spec }),
                );
            } catch (error) {
                console.error(`bili plugin: ${error instanceof Error ? error.message : String(error)}`);
                process.exit(1);
            }
            return;
        }
        if (pluginAction === "remove") {
            try {
                // #2155: best-effort note about still-open client windows.
                const removed =
                    pluginAgent === "codex"
                        ? await codexRemoveWithService()
                        : pluginRemove(pluginAgent!);
                const warn = await warnActivePluginSessions(pluginAgent!);
                console.log(warn === "" ? removed : removed + "\n" + warn);
            } catch (error) {
                console.error(`bili plugin: ${error instanceof Error ? error.message : String(error)}`);
                process.exit(1);
            }
            return;
        }
    }
    if (command === "pack") {
        try {
            if (packAction === "list") {
                for (const p of listResolvedPacks()) {
                    console.log(`${p.name}\t${p.version ?? "-"}\t${p.source}${p.description ? `  ${p.description}` : ""}`);
                }
                return;
            }
            if (packAction === "install") {
                const r = installPackFromNpm(packSpec!, { project: packProject, force: packForce });
                console.log(`installed pack "${r.name}"${r.version ? ` v${r.version}` : ""} -> ${r.file}`);
                return;
            }
            if (packAction === "remove") {
                console.log(`removed ${removePackFile(packSpec!, packProject)}`);
                return;
            }
        } catch (error) {
            console.error(`bili pack: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
        }
        return;
    }
    if (command === "export") {
        // The store lives where `sessionsDir()` points — which reads the config
        // file via BILI_CONFIG_FILE. Apply the -c/--config override BEFORE the
        // command (same as doctor/update below); without it `-c <name> export`
        // silently exports from the default store.
        for (const [k, v] of Object.entries(overrides)) {
            if (v !== undefined) process.env[k] = v;
        }
        try {
            const text = await exportSession(exportSelector, { output: exportOutput, full: exportFull, jsonl: exportJsonl });
            process.stdout.write(text + "\n");
        } catch (error) {
            console.error(`bili export: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
        }
        return;
    }
    if (command === "sessions" || command === "storage") {
        // Storage maintenance (#3928): standalone, no proxy needed — same
        // shape as export/doctor. The module owns all store access; failures
        // carry their own exit codes (1 = operation failed, 2 = usage).
        // Apply -c/--config (and friends) BEFORE the command: runSessionsCommand
        // opens the store at sessionsDir(), which resolves sessions.dir from the
        // config file named by BILI_CONFIG_FILE — this branch used to return
        // before the generic override loop below, so `-c <name> sessions ls`
        // silently listed the DEFAULT store (#7858).
        for (const [k, v] of Object.entries(overrides)) {
            if (v !== undefined) process.env[k] = v;
        }
        try {
            const r = command === "sessions"
                ? await runSessionsCommand({ sub: sessionsSub!, target: sessionsTarget, json: jsonOutput, noVacuum: sessionsNoVacuum, apply: sessionsApply, restoreTarget: sessionsRestoreTarget })
                : storageSub === "backup"
                    ? await runStorageBackupCommand({ keep: storageKeep, json: jsonOutput })
                    : storageSub === "repair"
                        ? await runStorageRepairCommand({ from: storageFrom, json: jsonOutput })
                        : await runStorageGcCommand({ days: storageDays, vacuum: storageVacuum, dryRun: storageDryRun, json: jsonOutput });
            process.stdout.write(r.text);
            if (r.code !== 0) process.exit(r.code);
        } catch (error) {
            console.error(`bili ${command}: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
        }
        return;
    }
    if (command === "doctor") {
        // Read-only lane audit (#1235). Same egress/channel wiring as `bili
        // update` so the registry freshness check honors -F and updateTag.
        for (const [k, v] of Object.entries(overrides)) {
            if (v !== undefined) process.env[k] = v;
        }
        let updaterResolveProxy: ((url: string) => string | undefined) | undefined;
        let updateTag: string | undefined;
        let advisoryUrl: string | undefined;
        try {
            const o = loadOptions();
            updaterResolveProxy = (url) => resolveProxy(o.routes, o.proxy, url, o.proxyFallback);
            updateTag = o.updateTag;
            advisoryUrl = o.advisoryUrl;
        } catch {
            // config unloadable — registry egress goes direct
        }
        try {
            const report = await runDoctor({ packageName: PACKAGE_NAME, runningVersion: VERSION, resolveProxy: updaterResolveProxy, updateTag, advisoryUrl });
            if (doctorFix) {
                // #3496: explicit repair pass — the read-only audit above stays
                // read-only; --fix is the only thing that writes dsh-profile
                // ledgers, and it prints every change it makes.
                const fixes = fixDshLedgers();
                report.ledgerFixes = fixes;
                process.stdout.write(doctorJson ? JSON.stringify(report, null, 2) + "\n" : renderDoctorReport(report) + "\n" + renderLedgerFixReport(fixes));
                if (fixes.some((f) => f.error !== undefined || f.residualFindings.length > 0)) process.exitCode = 1;
            } else {
                process.stdout.write(doctorJson ? JSON.stringify(report, null, 2) + "\n" : renderDoctorReport(report));
            }
        } catch (error) {
            console.error(`bili doctor: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
        }
        return;
    }
    if (command === "update") {
        // Manual one-shot update — bypasses the throttle. Apply flag
        // overrides first so `-F <proxy>` reaches loadOptions; the registry
        // and tarball egress then honor the same upstream-proxy decision as
        // model traffic (#609), and the configured channel (updateTag) so
        // `bili update` follows the same dist-tag as the background
        // auto-updater.
        for (const [k, v] of Object.entries(overrides)) {
            if (v !== undefined) process.env[k] = v;
        }
        let updaterResolveProxy: ((url: string) => string | undefined) | undefined;
        let updateTag: string | undefined;
        try {
            const o = loadOptions();
            updaterResolveProxy = (url) => resolveProxy(o.routes, o.proxy, url, o.proxyFallback);
            updateTag = o.updateTag;
        } catch (e) {
            console.error(`bili update: config load failed (${String(e)}); updater egress goes direct`);
        }
        if (updateVersion) {
            // #6804: install an EXACT published version (release or master
            // temp build). Explicit action: bypasses the throttle like a bare
            // `bili update`, and forceInstallVersion clears any local pin on
            // success (an explicit install beats a hold by definition).
            const v = updateVersion.replace(/^v/, "");
            const installDir = await findInstallDir(PACKAGE_NAME);
            const disk = installDir ? await readDiskVersion(installDir) : undefined;
            if ((disk ?? VERSION) === v && !updateForce) {
                console.log(`Already on ${v} — nothing to do. (--force reinstalls anyway.)`);
                return;
            }
            if ((disk ?? VERSION) === v) {
                console.log(`Already on ${v} — --force: reinstalling anyway.`);
            }
            const result = await forceInstallVersion(v, installDir, { packageName: PACKAGE_NAME, currentVersion: VERSION, autoUpdate: true, resolveProxy: updaterResolveProxy, updateTag }, "manual", "manual-cli", { allowSameVersion: updateForce });
            if (!result.ok) {
                console.error(`bili update: ${(result.error ?? "install failed").replace(/^advisory [^:]+: /, "")}`);
                process.exit(1);
            }
            console.log(`Installed ${v}. Restart bili to finish.`);
            return;
        }
        await checkForUpdate(
            { packageName: PACKAGE_NAME, currentVersion: VERSION, autoUpdate: true, resolveProxy: updaterResolveProxy, updateTag },
            true,
        );
        return;
    }
    if (command === "pin" || command === "unpin") {
        // #6804: local version pin — hold the installed version. Auto-upgrade
        // keeps checking + reporting but never installs (see the guard in
        // checkForUpdate). Machine-level state in the cache dir
        // (.pin.json); no config key. Pin target = the ON-DISK version when
        // detectable (that is what the updater compares against), else the
        // running version.
        const installDir = await findInstallDir(PACKAGE_NAME);
        const disk = installDir ? await readDiskVersion(installDir) : undefined;
        const version = disk ?? VERSION;
        if (command === "unpin" || pinClear) {
            const removed = await clearPin();
            console.log(removed ? `Pin on ${version} released. Auto-upgrade resumes on the next check.` : `No pin to release.`);
            return;
        }
        if (!pinDuration) {
            const state = await resolvePinState(version);
            if (state.kind === "none") {
                console.log(`No pin — installed ${version}, auto-upgrade is active. Set one with: bili pin [1h|12h|1d|7d|forever]`);
            } else if (state.kind === "active") {
                console.log(`Pinned ${version} — ${formatPinUntil(state.pin)} (set ${new Date(state.pin.setAt).toISOString()}). Release with: bili unpin`);
            } else {
                console.log(`No pin — the record on ${state.pin.version} ${state.kind === "expired" ? "expired" : `is stale (installed ${version})`} and was removed.`);
            }
            return;
        }
        const parsed = parsePinDuration(pinDuration);
        if ("error" in parsed) {
            console.error(parsed.error);
            process.exit(2);
        }
        const now = Date.now();
        const until = parsed.ms !== undefined ? now + parsed.ms : undefined;
        await writePin({ v: 1, version, setAt: now, ...(until !== undefined ? { until } : {}) });
        console.log(`Pinned ${version} — ${formatPinUntil({ until })}. Auto-upgrade keeps checking but will not install; release with: bili unpin`);
        return;
    }
    if (command === "install") {
        // #7806: source-build install from a git ref (branch/tag/PR number/
        // PR URL) — the lane for code that was never published, where
        // `bili update [version]` (#6804) cannot reach. Auto-pins the result
        // (default 30d) so auto-upgrade stays check-only; explicit `bili
        // update` / `unpin` still break through. Never kills running
        // processes; the new build takes effect on restart.
        if (installStatusCmd) {
            // `status` takes no other arguments — a stray ref would otherwise
            // be silently ignored (R2 review, #7806).
            if (installRef !== undefined || installDuration !== undefined) {
                console.error("bili install: status takes no ref/duration arguments");
                process.exit(2);
            }
            const st = await installStatus();
            console.log(st.line);
            return;
        }
        if (!installRef) {
            console.error(`bili install: a ref is required — branch, tag, PR number, PR URL, or the repo URL (e.g. bili install 7738), or: bili install status`);
            process.exit(2);
        }
        try {
            const r = await installFromRef(installRef, {
                pinDurationText: installDuration,
                force: installForce,
                log: (line) => console.error(`  ${line}`),
            });
            if (r.skipped) {
                console.log(`already installed: ${r.version} from ${r.spec.kind === "pr" ? `PR ${r.spec.ref.split("/")[1]}` : r.spec.ref} (${r.sha.slice(0, 8)}) — nothing rebuilt. (--force rebuilds.)`);
                return;
            }
            const what = r.spec.kind === "pr" ? `PR ${r.spec.ref.split("/")[1]}` : r.spec.ref;
            console.log(`installed ${r.version} from ${what} (${r.sha.slice(0, 8)}) → ${r.installDir}`);
            console.log(`pinned ${r.pinDescription} — auto-upgrade keeps checking but will not install; \`bili unpin\` (or an explicit \`bili update\`) resumes moving.`);
            // Post-install proof: run the NEW dist's own `--version` so the
            // commit/hash the user sees below is the one actually installed
            // (the install log's short sha used to look "different" from
            // bili's reported commit — both now show the same 8-char form).
            try {
                const probe = await new Promise<{ ok: boolean; out: string }>((resolve) => {
                    execFile(process.execPath, [path.join(r.installDir, "dist", "index.js"), "--version"], { env: childEnv(), timeout: 30_000 }, (err, stdout) => resolve({ ok: !err, out: stdout }));
                });
                if (probe.ok) for (const line of probe.out.trim().split("\n")) if (line.trim()) console.log(`  ${line.trim()}`);
            } catch { /* best-effort proof — never fail the install on it */ }
            console.log("Restart bili and any running sessions to run the new build.");
        } catch (error) {
            console.error(`bili install: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
        }
        return;
    }
    if (command === "test") {
        if (client === "pi") {
            await runTestPi({ overrides, mitmDomains });
            return;
        }
        console.error("bili test: only 'pi' supported for now");
        process.exit(2);
    }
    if (command === "launch") {
        await runLaunch({ client: client!, clientArgs, mitmDomains, overrides });
        return;
    }

    for (const [k, v] of Object.entries(overrides)) {
        if (v !== undefined) process.env[k] = v;
    }

    // CLI flags override env (which overrides the config file inside
    // loadOptions). Merge into process.env so loadOptions picks them up.
    // First run: seed a template config so the user has a file to edit rather
    // than a bare error. No-op if it already exists.
    ensureConfigTemplate();
    const opts = loadOptions();
    // #2833: SQLite engine self-bootstrap — bounded (60s budget, #3338) and fail-safe; only
    // fetches when unified storage is requested AND no builtin/host engine
    // exists, so the common case costs nothing. Must complete before the first
    // session store opens (the store resolves its engine at construction).
    const bootstrapOutcome = await ensureSqliteEngine({
        resolveProxy: (url) => resolveProxy(opts.routes, opts.proxy, url, opts.proxyFallback),
    });
    recordEngineBootstrap(bootstrapOutcome);
    let server: Awaited<ReturnType<typeof startServer>>;
    try {
        server = await startServer(opts);
    } catch (err) {
        // #5096: a launcher-spawned child that dies pre-listen holds the
        // port with a failure page instead of leaving the web UI unreachable;
        // resolves immediately (rethrow, normal exit-1 path) when manual.
        await serveStartupFailurePage(opts, err);
        throw err;
    }

    // #3754: config-file edits don't hot-reload — this process holds whatever
    // loadOptions() resolved at startup until restart. Log the effective
    // update-lane values once so an operator can verify what actually took
    // effect (the #3752 "I set autoUpdate:false and nothing changed" trap).
    loggerLog("info", `[update] effective settings (this process, until restart): autoUpdate=${opts.autoUpdate} advisoryCheck=${opts.advisoryCheck} releaseNotesCheck=${opts.releaseNotesCheck} autoRestartOnUpdate=${opts.autoRestartOnUpdate ?? false}`);

    // Start background auto-update after the server is listening so a slow
    // registry check never delays startup or races the listen socket.
    // Resolver reads opts fields per call, so web-UI hot-reload of proxy
    // settings (server.ts mutates opts in place) is picked up live (#609).
    // #3719: one shared options object — the background loop and the web
    // 更新/Updates tab's manual actions run on identical throttle/lock/
    // proxy/advisory gates.
    const updateOpts = {
            packageName: PACKAGE_NAME,
            currentVersion: VERSION,
            autoUpdate: true,
            resolveProxy: (url: string) => resolveProxy(opts.routes, opts.proxy, url, opts.proxyFallback),
            updateTag: opts.updateTag,
            // F2 (review): an advisory whose target cannot be resolved on the
            // registry must not stall the normal self-update loop forever —
            // advisoryDeferring() goes false while lastError says "cannot resolve".
            advisoryActive: advisoryDeferring,
            // #1588-A: even when no advisory is active against this machine,
            // never install a candidate that falls inside a freshly parsed
            // affected range (rollback-form advisories cover latest too).
            advisoryBlocksVersion,
            // #2456: defer the post-restart follow-latest install until the
            // advisory's first check has consulted its feed — otherwise the
            // update loop's first check races it and installs an affected
            // latest before the #1588-A candidate gate can see the range.
            advisoryAwaitingFirstCheck,
            onStaleInstall: createAutoRestartHandler({
                enabled: opts.autoRestartOnUpdate ?? false,
                packageName: PACKAGE_NAME,
                server,
                host: opts.host,
                portProvider: () => {
                    const addr = server.address();
                    return addr && typeof addr === "object" ? addr.port : opts.port;
                },
                log: loggerLog,
                destroyLingeringSockets: restartForceCloseOf(server),
            }),
        };
    // The manual channel is independent of the auto channel: installs whose
    // auto-update is off still need the panel's 立即检查/升级 buttons to work.
    if (opts.autoUpdate) {
        startAutoUpdate(updateOpts);
    }
    registerUpdateActions(updateOpts);
    // #1481: the advisory watcher runs independently of autoUpdate — its whole
    // point is to reach installs whose auto-update is off.
    if (opts.advisoryCheck) {
        startAdvisoryWatcher({
            packageName: PACKAGE_NAME,
            currentVersion: VERSION,
            advisoryUrl: opts.advisoryUrl,
            resolveProxy: (url) => resolveProxy(opts.routes, opts.proxy, url, opts.proxyFallback),
            onStaleInstall: createAutoRestartHandler({
                enabled: opts.autoRestartOnUpdate ?? false,
                packageName: PACKAGE_NAME,
                server,
                host: opts.host,
                portProvider: () => {
                    const addr = server.address();
                    return addr && typeof addr === "object" ? addr.port : opts.port;
                },
                log: loggerLog,
                destroyLingeringSockets: restartForceCloseOf(server),
            }),
        });
    }
    // #1870 release-notes visibility (#1977 silent by default) — fetch +
    // cache only (never installs, never restarts). Runs independently of
    // autoUpdate for the same reason as the advisory watcher: installs with
    // auto-update off still deserve to learn when a critical-tier fix exists.
    if (opts.releaseNotesCheck) {
        startReleaseNotesWatcher({
            packageName: PACKAGE_NAME,
            currentVersion: VERSION,
            releaseNotesUrl: opts.releaseNotesUrl,
            resolveProxy: (url) => resolveProxy(opts.routes, opts.proxy, url, opts.proxyFallback),
        });
    }
    // #5548 P3: remote announcements feed (display-only, like release notes)
    // — independent of autoUpdate for the same reason as the other watchers.
    startRemoteNoticesWatcher({
        remoteAnnouncementsUrl: opts.remoteAnnouncementsUrl,
        resolveProxy: (url) => resolveProxy(opts.routes, opts.proxy, url, opts.proxyFallback),
    });
    // #5548: notice dismissal receipts ride the unified storage — hydrate the
    // in-memory view once at boot (and migrate any legacy JSON file one time).
    void hydrateNoticeReceipts();
    // #5753: the same carrier rules now cover host-plugin dismissals, the
    // apig-resign pending queue, the rollout install id, and the
    // prefix-affinity snapshot. All no-op on instances without a unified store and
    // before anything created the storage singleton.
    void hydrateHostPluginDismissals();
    void hydrateResignPending();
    void hydrateRolloutIdentity();
    void hydrateAffinityUnified();
}
