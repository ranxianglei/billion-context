// Shared LIVE_FILES table (#3182 fix): the process-spawning test files.
// run-ci-tests.mjs enforces the SPAWN_RE tripwire against this list, and
// tests/preload-zone-slot.mjs assigns each entry its own zone port band so
// concurrent files on one shard runner never fight over the default 18787
// base (#3182/#3184/#3188: port-zone-live pinned 18787 while other live
// files' daemons ladder-drifted onto it under --test-concurrency 4).
// KEEP IN SYNC: adding a process-spawning suite means adding it here (the
// tripwire fails CI until you do); slot = index here.
export const LIVE_FILES = [
    "tests/codex-mcp-shell.test.ts",
    "tests/codex-plugin-version-sync.test.ts",
    "tests/session-transient-memory.test.ts",
    "tests/auto-restart.test.ts",
    "tests/bounded-storage-scale.test.ts",
    "tests/build-info.test.ts",
    "tests/cache-theorem.test.ts",
    "tests/claude-native.test.ts",
    "tests/codex-concurrent-launch.test.ts",
    "tests/e2e-plugin-tool-routing.test.ts",
    "tests/graceful-close.test.ts",
    "tests/hermes-native.test.ts",
    "tests/hook-command.test.ts",
    "tests/hook-graceful-exit.test.ts",
    "tests/index-entry-guard.test.ts",
    "tests/issue1958-routed-warn.test.ts",
    "tests/issue2752-forward-partial-outcome.test.ts",
    "tests/issue3472-mcp-structured-text.test.ts",
    "tests/issue4341-early-twin-adoption.test.ts",
    "tests/issue760-percall-conversation.test.ts",
    "tests/issue927-opencode-install.test.ts",
    "tests/kimi-native.test.ts",
    "tests/launcher-plugin-mode.test.ts",
    "tests/launcher-sqlite-overlay.test.ts",
    "tests/launcher.test.ts",
    "tests/logger-epipe.test.ts",
    "tests/mcp-native-thread.test.ts",
    "tests/multi-instance-live.test.ts",
    "tests/omp-native.test.ts",
    "tests/opencode-native.test.ts",
    "tests/overlay-busy-lock.test.ts",
    "tests/pi-native.test.ts",
    "tests/port-zone-live.test.ts",
    "tests/port-zone.test.ts",
    "tests/release-ci-gate.test.ts",
    "tests/test-suite-lock.test.ts",
    "tests/text-safe.test.ts",
    "tests/watchdog-health-daemon.test.ts",
    "tests/watchdog-health.test.ts",
    "tests/win-cmd-argv.test.ts",
    "tests/zcode-mcp-degraded.test.ts",
    "tests/zcode-real-cli.test.ts",
    // appended, NOT alphabetical: slot = index drives each file's zone port
    // band (preload-zone-slot), so mid-list inserts renumber every later band
    "tests/storage-durability.test.ts",
    "tests/server-close-all-connections.test.ts",
    // both spawn the corrupt-index-child helper (unified-store cold-load
    // corruption probes, #4216/#4249 follow-ups); append-only per the note above
    "tests/storage-engine-proofs.test.ts",
    // lock-holder CHILD process parks on a hermetic mkdtemp index.db (#2195
    // release-gate pin); binds no ports — zone slot is a formality
    "tests/storage-open-busy-lock.test.ts",
    "tests/web-storage-banner.test.ts",
    // #4434 (split-brain surface): spawns bili CLI children against a throwaway
    // origin; own probe server is listen(0) so only the zone band matters
    "tests/issue-split-brain-surface.test.ts",
    // #3890: spawns the drain fixture; that fixture is listen(0) and reports
    // READY <port>, so no zone band is needed — the entry is for the tripwire
    "tests/issue3890-parent-gone-confirm-drain.test.ts",
    // #4811: ensureProxyRunning rows drive real instance records + probe
    // servers; every socket is listen(0), spawns are mocked, so the zone band
    // is belt-and-braces like #3890's — the entry is for the tripwire
    "tests/issue4811-dsh-busy-drop-selfheal.test.ts",
    // #4977: spawns real CLI children against listen(0) ports (zombie holds
    // the port; the ghost row binds it); zone band is belt-and-braces like
    // #4341's — the entry is for the SPAWN_RE tripwire
    "tests/issue4977-present-twin-persist-gate.test.ts",
    // #4982: integration rows spawn bili children against freePort() picks and
    // follow each child's REGISTERED port (ladder-tolerant); BASE is an
    // in-memory-only value, so no zone band is needed — the entry is for the
    // tripwire
    "tests/issue4982-draining-twin-ladder.test.ts",
    // #4994: ensureProxyRunning timeout-adoption rows drive fully mocked
    // children + a fake clock; nothing is spawned and no socket is bound
    // (the 1899x ports appear only in tmpdir log-file names) — like #3890's
    // the entry is for the tripwire (its SPAWN_RE hit is the identifier
    // "spawnLogOffset" in a code comment)
    "tests/issue4994-spawn-timeout-adopt.test.ts",
    // #5114: contract test for the storage-baseline preload's XDG dir sandbox;
    // spawns a bare `node -e` child that only prints env — no ports, no
    // servers, so the zone band is irrelevant; the entry is for the tripwire
    "tests/preload-sandbox-dirs.test.ts",
    // #5046/B: spawns one bare `node -e` dummy child purely as a live PID
    // holder for the lock-file fixtures — no ports, no servers, so the zone
    // band is irrelevant; the entry is for the tripwire
    "tests/issue5046-second-writer-degrade.test.ts",
    // #4762: in-process eval workers only (wedge probes), never bind a port -
    // the entry exists for the spawn tripwire alone, like #3890
    "tests/event-loop-watchdog.test.ts",
    // #5012: logger-seam children only (stdio pipes, never bind a port) - the
    // entry exists for the spawn tripwire alone, like #3890
    "tests/issue5012-stdout-leg-mute.test.ts",
    // #5152: spawns the beat-receiver fixture, which is listen(0) and publishes
    // its port through a file; the sender under test is a worker_threads worker
    // POSTing to that ephemeral port. No zone band is needed — the entry is for
    // the tripwire. Concurrency reviewed: the fixture owns no shared port, its
    // state lives under a per-run tmpdir, and each test uses its own receiver +
    // origin, so the refcounted-worker table never sees cross-test collisions.
    "tests/issue5152-owner-beat-survives-host-stall.test.ts",
    // #4612: spawns an idle node child as the "other live process" fixture;
    // binds no ports, mkdtemp-isolated per test
    "tests/issue4612-gc-online-guard.test.ts",
    // #5487: spawns a one-shot sealer child (process.execPath) against its own
    // mkdtemp dir to exercise concurrent sealing; no sockets are bound, so no
    // zone port band is needed — the entry is for the SPAWN_RE tripwire alone
    "tests/log-retention.test.ts",
    // #5631 restart survival: real bili proxy children under OS signals
    // (SIGTERM/SIGKILL/clean shutdown). Private mkdtemp homes per lane-arm,
    // probed-free ports re-probed on every restart — no band reuse.
    "tests/issue5631-restart-survival.test.ts",
    // #5666: process-liveness regression — spawns ONE bare node child (--import
    // tsx) that arms a keepalive through the real scheduler and asserts it exits
    // on its own; the child runs under a per-run mkdtemp XDG sandbox, does no
    // network I/O and binds no port, so no zone band is needed — the entry is for
    // the tripwire alone, like #3890/#5114
    "tests/cache-keepalive.test.ts",
    // #5955: the only real child is ONE bare `node -e ""` spawned purely to
    // hand back an already-reaped pid (win32 taskkill-then-SIGKILL silence);
    // the takeover ladder itself runs on INJECTED deps — no proxy is started,
    // no port is bound, no shutdown/kill signal ever reaches the OS. Fixed
    // fake origins only, so no zone band is needed — the entry is for the
    // tripwire alone, like #3890/#5114/#5666
    "tests/issue5955-wedged-same-lane-takeover.test.ts",
    // #5940: the wiring facet spawnSyncs one bare node child (--import tsx) that
    // drives the real background quick_check worker on a per-run mkdtemp fixture
    // DB; the spawn is synchronous (blocks the shard runner while it runs), the
    // child binds no port and does no network I/O, so no zone band is needed —
    // the entry is for the tripwire alone, like #3890/#5114
    "tests/integrity-worker-stderr.test.ts",
    // Real npm pack/install children use mkdtemp package fixtures and the
    // preload's per-process XDG roots; they bind no listener ports.
    "tests/pack-install.test.ts",
    // Runs the Linux janitor shell against per-case local API fixtures; no ports or credentials.
    "tests/ci-janitor-fork-heads.test.ts",
    // Spawns short-lived `bash -c` children executing the extracted ci.yml plan
    // script with env fixtures; results land in mkdtemp dirs — no ports, no
    // credentials, no long-lived listeners, safe under --test-concurrency.
    "tests/ci-stale-pr-gate.test.ts",
    // #7858: spawns `node --import tsx src/index.ts -c <name> sessions ls`
    // in an mkdtemp XDG sandbox (hermetic dirs, no network/ports/creds).
    "tests/cli-config-flag-store.test.ts",
    // #7806: spawns short-lived fake `git`/`npm` PATH-shim children against
    // mkdtemp dirs (shimmed global root, fixture source tree); no network,
    // no ports, no credentials, safe under --test-concurrency.
    "tests/install-ref.test.ts",
    // Heap-bounded log readers in isolated children; private files, no sockets.
    "tests/web-logs-query.test.ts",
    // Native-zstd absence is simulated in an isolated Node child; it binds
    // no sockets and changes only that child's built-in module exports.
    "tests/content-encoding-zstd.test.ts",
    // One Linux-only Node child reads fixture system CAs and exits within 10s;
    // no child ports or network I/O. In-process HTTPS fixtures use listen(0).
    "tests/upstream-ca-default-trust.test.ts",
    // #7156: the close-time cache-refresh gate test spawns ONE bare `node -e`
    // dummy child purely as a live PID holder for the <db>.lock fixture — no
    // ports, no servers, mkdtemp-isolated per test, SIGKILL'd in t.after, so
    // the zone band is irrelevant; the entry is for the tripwire, like
    // #5046/#4612.
    "tests/storage-integrity-cache.test.ts",
    // #7156: the only child is spawnSync("true") in freshDeadPid() — a
    // guaranteed-dead pid for the stale-lock fixture; no ports, no servers,
    // mkdtemp-isolated per test, so the zone band is irrelevant; the entry is
    // for the tripwire, like #5046/#4612.
    "tests/storage-backup-repair.test.ts",
    // #8167: two real `node --import tsx` store children on one mkdtemp
    // index.db (cross-process lock ownership); binds no ports, no servers,
    // children SIGKILL'd in t.after, so the zone band is irrelevant — the
    // entry is for the SPAWN_RE tripwire alone, like #5046/#4612.
    "tests/issue8167-lock-lifecycle.test.ts",
    // #8314: egress restart-survival e2e — spawns ONE real bili proxy child
    // (dist/index.js start) on a fixed port (EGRESS_E2E_PROXY_PORT, default
    // 19942, re-probed free before every restart); hermetic upstream stub
    // (#9044 fork-e2e pattern) drives the fold-survival flow, so it never
    // skips and is CI-safe, per-run mkdtemp XDG sandbox, child detached
    // and SIGTERM'd → process-group SIGKILL'd in teardown. No zone band is
    // needed (explicit --port, no zone env) — the entry is for the SPAWN_RE
    // tripwire alone, like #5631's restart-survival rows.
    "tests/egress-restart-e2e.test.ts",
    // #7819 stopgap: CI hang watchdog + --test-timeout unit coverage
    // (scripts/ci-watchdog.mjs). E2E cases spawn short-lived sleeper children
    // and SIGKILL their own tree — registered for the SPAWN_RE tripwire alone,
    // no zone band needed (nothing listens; kill targets only own children).
    "tests/ci-watchdog.test.ts",
    // #9327: gate egress-db-assert e2e — spawnSync a one-shot
    // `node scripts/gate/egress-db-assert.mjs` child against a mkdtemp
    // synthetic index.db (fixed-hash PASS case + control-DB FAIL case).
    // The child binds no ports, starts no servers — registered for the
    // SPAWN_RE tripwire alone, like #7819's ci-watchdog rows.
    "tests/gate-egress-db-assert-9327.test.ts",
    // #9361: gate egress-db-assert e2e — spawnSync a one-shot
    // `node scripts/gate/egress-db-assert.mjs` child against a mkdtemp
    // synthetic index.db (M1 active-flip DB + M3 claim-theft DB, both
    // PASS cases). The child binds no ports, starts no servers —
    // registered for the SPAWN_RE tripwire alone, like the #9327 row.
    "tests/gate-egress-db-assert-9361.test.ts",
    // #9368: gate egress-db-assert e2e — spawnSync a one-shot
    // `node scripts/gate/egress-db-assert.mjs` child against a mkdtemp
    // synthetic index.db (three detail-list-cap planes: dangling=25,
    // live-rids-missing=25, msgid-mismatch=25 — each pins the 20-entry
    // display cap + "(+N more)" marker with full counts). The child binds
    // no ports, starts no servers — registered for the SPAWN_RE tripwire
    // alone, like the #9327/#9361 rows.
    "tests/gate-egress-db-assert-9368.test.ts",
    // gate eg-mode-assert e2e — spawnSync a one-shot
    // `node scripts/gate/eg-mode-assert.mjs --json` child against a mkdtemp
    // synthetic index.db (the user-enumerated eg-on invariant planes: eg<->state
    // join, post-compression summary, nudge sanity, rid/op_seq density, U audit,
    // misc reconciliation; raw-SQL precedent gate-egress-db-assert-9327/9361).
    // The child binds no ports, starts no servers — registered for the SPAWN_RE
    // tripwire alone, like the rows above.
    "tests/gate-eg-mode-assert.test.ts",
    // #9591: hash-guard CLI smoke spawns the guard script (zero deps, binds
    // no ports); zone band is belt-and-braces — the entry is for the tripwire
    "tests/egress-dupwrite-guard.test.ts",
    // codex plugin-install config.toml handling: parseToml validates the written
    // file through a short-lived SYNCHRONOUS `python3 -c tomllib` child
    // (spawnSync, blocks the shard runner while it runs); per-test mkdtemp
    // CODEX_HOME, no ports, no servers, no network I/O — no zone band needed,
    // the entry is for the SPAWN_RE tripwire alone, like #5940's rows.
    "tests/codex-bili-header-comment.test.ts",
    // #9987 prepareCodexHome bili-subtable stripping: same synchronous
    // `python3/python tomllib` parse child (spawnSync); mkdtemp-isolated fixture
    // homes, the ORIGIN 127.0.0.1:8787 is a config string that is never bound,
    // no ports — tripwire only, like the row above.
    "tests/codex-config-bili-subtable.test.ts",
    // #9968 hermes plugin JSONC config reads: drives hermes-plugin/__init__.py
    // through a short-lived SYNCHRONOUS `python3 driver.py` child (spawnSync,
    // 30s timeout); per-run mkdtemp XDG/HERMES homes, no ports, no network, and
    // it skips cleanly when no python interpreter exists — tripwire only, like
    // the rows above.
    "tests/hermes-jsonc-config.test.ts",
];

/** Band width per live file: the zone ladder drifts +1 per EADDRINUSE retry;
 *  32 gives every file's in-file ladder more headroom than any suite uses
 *  (observed max drift is +2). Bases stay far below the Linux ephemeral
 *  range (32768), so bands never collide with freePort()/listen(0) picks. */
const ZONE_SLOT_BAND = 32;

/** First band starts one band ABOVE the default base so bare 18787 is never
 *  a CI target: any file that (wrongly) spawns without inheriting the
 *  injected env lands on the default base and collides with nobody's
 *  assertions — it fails loudly in its OWN suite instead of poisoning
 *  others. */
export function zonePortForSlot(slot) {
    return 18787 + (slot + 1) * ZONE_SLOT_BAND;
}
