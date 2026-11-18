# Module: self-update & install lanes (`src/update.ts` + lane modules)

> Part of the [architecture hub](../architecture.md) · 中文: [update.zh-CN.md](./update.zh-CN.md) · as of 2026-11-08, master

![Self-update module](./assets/update.en.svg)
(bitmap fallback: [update.en.png](./assets/update.en.png))

## Responsibility

Get every copy of bili on a machine to the newest version without bricking anything — and make permanent divergence between copies a detectable bug. This is the one module whose own bug converts every future release into an outage, so it sits in the human-review tier (§7.4) with a NO-OP validation-release protocol before any change ships.

## Principles

- **One writer per copy, chosen by install source (#991/#1196).** A copy installed through a host's own channel (dsh market, opencode/pi managers, pnpm store) is owned by that host: bili NEVER writes it in place.
- **Every copy has a LIVE update path.** Global self-update, or reference at the global dist, or the host's channel — "frozen forever" is the bug class this contract exists to kill.
- **Transients are bounded, permanents are bugs.** Lanes converge to the registry version within one check cycle (~3 min) plus a host restart.

## How it works

**Self-updater (`update.ts`).** Checks the npm registry every 3 min by default (`CHECK_INTERVAL_MS`, knob-overridable #2030; the first check per process ignores the throttle). Updates are tarball extraction, NOT `npm install` — no lifecycle scripts ever run on user boxes. The global install swaps in place. In plugin mode the injected code lives in the HOST process: new code only takes effect after a host restart, and a broken injection degrades model traffic to uncompressed direct — visible via the panel banner and `/__bili/status` `attribution` (#3581). Version locking: a local pin (`bili pin [duration]`, state in `src/update-pin.ts`) or an installed prerelease/temp build is *reported* when a newer tag-channel version exists but never auto-installed — auto-upgrade only moves within its own tag channel; an explicit `bili update`, `bili unpin`, or an advisory repair releases it (#6804).

**Install lanes.** Global (`npm i -g`, self-updating) · reference lanes (omp/claude/codex/kimi/zcode/hermes — no copy, point at the global dist) · host worlds (dsh profile bundle, opencode/pi trees — updated through the host's own channel, driven by the global self-update AND by the copy's own periodic check when no global ever runs, #1196) · launchers (`bili <client>` overlay mode: zero persistent copy) · source lane (`bili install <ref>`: `src/install-ref.ts` shallow-clones a branch / tag / PR head — or the canonical repo URL, resolved to its default branch at install time (other GitHub repos are refused up front) — into a cache dir, builds (the ref is stamped into `dist/build-info.json` for provenance), backs up the current install (keeps 2), and `npm i -g <dir> --install-links` — a real copy, never a symlink (#1225); installs are auto-pinned, default 30 days, check-only: an unpublished build never auto-sweeps, #7806). Provenance surface: `bili --version` and `bili install status` report where this copy came from (npm registry / git source / local source build), when it was built, and — for source installs — the ref and commit; the commit is always printed in the same 8-char short form in install logs, `--version`, and status lines so the hashes visibly match.

**Ledger convergence.** The desktop dsh profile is the one copy bili owns outright; its self-heal swaps `node_modules/billion-context` directly, so `convergeDshLedger` (`src/dsh-ledger.ts`) also moves the profile manifest's declared spec AND the lockfile's recorded resolution in the same operation (#3496) — a writer that moves only the copy manufactures the drift #3224 detects. Pre-existing drift converges on explicit demand only: `bili doctor --fix`. `plugin-install.ts` only drives the host's own channel (`dsh plugin add`), never installs a second copy beside it (#966).

**Maturity gate.** Before the desktop self-heal installs a new version, `release-maturity.ts` checks the host's pnpm `minimumReleaseAge` policy — resolved per key in pnpm's own precedence (env `pnpm_config_*` > project `pnpm-workspace.yaml`/`.npmrc` > user `~/.npmrc` > global config), with `minimumReleaseAgeExclude` matched by the pnpm version-policy grammar. An immature release is deferred to the next cycle (no strike); if the publish time or the policy cannot be established, the refresh fails closed (strike, copy/manifest/lockfile untouched) — the updater never bypasses the host's maturity policy (#7139).

**Advisory & restart.** `advisory.ts` watches for critical defects and files an advisory (#1481 — a human acts, the machine never rolls back on its own); `update-notes.ts` carries tiered release notes (severe-only by default, #1870); `restart.ts` offers opt-in self-restart once newer code is on disk (#811).

## Hard rules

Human-review tier (§7.4) — no auto-merge; changing `update.ts` requires a NO-OP validation release first; `link:`/`file:` dev pins are never refreshed (`isRegistryDepSpec` gate); npm publish only ever happens via CI on a release-PR merge.

## Key entries

`src/update.ts` (updater — load-bearing) · `src/update-pin.ts` · `src/release-maturity.ts` (pnpm maturity gate for the desktop lane, #7139) · `src/advisory.ts` · `src/restart.ts` · `src/plugin-install.ts` · `src/dsh-ledger.ts` · `src/dsh-channel.ts` · `src/pi-channel.ts` · `src/launcher.ts`

## Related

[webui](./webui.md) (update actions surface) · [AGENTS.md — Install-Lane & Update-Ownership Contract](../../AGENTS.md) · [reference/release.md](../../reference/release.md)
