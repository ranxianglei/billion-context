#!/usr/bin/env node
// #2816: CI test scheduling. Baseline logs prove the old runner default
// (availableParallelism()-1) was ALREADY concurrent: the sum of per-test
// durations (~630s ubuntu / ~1110s windows) fits inside the step wall
// (373s / 688s) only if several files ran at once. This pinned concurrency=4
// explicitly (raised to 6 on 2026-12-27 — see below). A two-phase prototype
// (serial "live" phase + concurrent pool)
// was measured first: the serial phase idled the other cores for 3-4 min
// without buying stability — live/process suites have run mixed with the rest
// on dedicated runners for months without #1248-class flakes (#1248 gates
// loaded local sandboxes via env, not CI), and 4 slots dilute live-live
// pairing (P(two live in flight) ≈ C(4,2)·(32/613)² ≈ 5%, vs ≈ 8% at the old
// c=3). Same tests, assertions and env as `npm test` — only the scheduler
// changes. Local `npm test` is untouched (this script is CI-only).
//
// 2026-12-27: default concurrency 4 -> 6 (CI_TEST_CONCURRENCY knob). The
// suite tripled (~613 -> ~1608 files) since #2816 pinned c=4, and the
// scheduled FULL matrix (run 52062948562) measured legs at 7-10min ubuntu /
// 16-29min windows. A/B on a 4-core sandbox (same 5-preload chain): a
// 60-file non-LIVE subset ran c=6 at 1.42x c=4 (167s -> 118s), and the full
// LIVE_FILES set (82 process-spawning files) ran c=6 at 1.45x c=4 (133s ->
// 92s) with an IDENTICAL failure set at both concurrencies — no live-live
// contention regression. The pairing probability this comment guarded rises
// C(4,2)->C(6,2) at the SAME ~5% live share (32/613 -> 82/1608): ~1.6% ->
// ~3.9% — the arithmetic moved against us, so the A/B identical-failure-set
// result and #3182's per-file zone-port bands are the actual guard, not the
// pairing math. The shard re-split (ci.yml ubuntu /6, windows /10) plus this
// knob put the slowest leg back at ~5min.
//
// LIVE_FILES is a tripwire, not a gate: every process-spawning suite must be
// registered there so adding a new one fails the job until someone reviews
// its concurrency assumptions (#1248) instead of silently riding the default
// concurrency (c=4 when this tripwire was written; c=6 since 2026-12-27).
//
// #3029: attribution + bounded flake recovery for "swallowed" file-level
// failures. When a test child dies SILENTLY (non-zero exit, no stderr — OOM
// kill, tsx/esbuild worker death, race exit under concurrency), node --test
// collapses it to one file-level `not ok <file>` whose only payload is
// `error: 'test failed'` and zero subtests; NO reporter can surface an error
// the child never emitted. On failure this runner therefore: captures exit
// code + signal (previously discarded by an empty catch) plus a resource
// snapshot (free/total mem, loadavg, node version, platform); detects the
// swallowed shape (a top-level `not ok … *.test.ts` — successful files promote
// their inner tests to top level by test name and never emit a file-level
// entry); re-runs each such file in ISOLATION for attribution; then retries
// the whole phase ONCE and exits 0 only if that retry is green (a confirmed
// transient) — unless EVERY isolated re-run reproduced (or re-hung), in which
// case the break is deterministic and the retry is skipped entirely: a second
// full shard window could only re-prove it. Concrete assertion failures
// (subtests ran and reported a real message) are NOT the swallowed shape →
// they fail hard immediately, no retry, so a real regression is never masked.
//
// #3665: a SECOND recoverable shape rides the same bounded-retry guarantee: TAP
// tail `fail 0` with `cancelled > 0` — every loss is an event-loop-drain
// cancellation ("Promise resolution is still pending but the event loop has
// already resolved"), i.e. ZERO assertion failures. Observed 5+ times across 4
// branches / 2 windows lanes / 2 files, always alongside contaminated-runner
// signals (a leaked process holding a zone port, ENOSPC at job start); the same
// lane ran green on master concurrently. Shape classification lives in
// ci-failure-shapes.mjs (unit-tested there); the action mirrors #3029 minus the
// isolated re-runs: retry the whole shard once, exit 0 only if that retry is
// green. A deterministic hang reproduces on the retry and still fails.
//
// #4347: a THIRD recoverable shape rides the same bounded-retry guarantee: every
// failing subtest carries an OS transient-lock errno (EBUSY/EPERM/EACCES/
// ENOTEMPTY/EMFILE) on an unlink/rmdir inside a rimraf teardown stack — the
// #2799/#2908 family, where Windows AV/indexer briefly locks a freshly-written
// index.db past tests/tmp-rm.ts' ~9.6s retry ladder (observed twice in 24h on
// the windows-22-1 lane: PR #4334 head job + master 9e2d2170, byte-identical
// signatures, both runs failing the two corrupt-index.db tests). An EBUSY
// unlink is never an assertion regression; the action mirrors #3029 minus the
// isolated re-runs: retry the whole shard once, exit 0 only if green. A
// DETERMINISTIC lock (a genuine handle leak) reproduces on the retry and still
// fails, so no regression can be masked. Raw user-code unlinkSync EBUSY (no
// rimraf frames) stays concrete and unretried — see ci-failure-shapes.mjs.
//
// #4212 (#3665 round 3): the same-runner retry provably cannot recover a
// persistent drain (it reproduced 8/8 across jobs in a 30-min window on
// 2026-10-21, then a fresh-runner full matrix went green). So a TWICE-drained
// phase on a merge-gating event (pull_request/merge_group) now passes WITH a
// loud ::warning naming the cancelled tests instead of going red and waiting
// for a human to draw a fresh runner (PR #4206 sat red ~40 min with zero
// assertion failures). push/schedule/dispatch — the fresh-runner probes — and
// every non-drain shape fail exactly as before, so a genuinely deterministic
// drain is still caught within one push run / the 30-min scheduled cadence.
//
// #4161: a FOURTH recoverable shape rides the same bounded-retry guarantee:
// every failing subtest carries one of the strict timing-assertion signatures
// observed failing GREEN code on windows-latest node-22 shards under runner
// load (2026-10-21, victims rotating across runs, master itself hit it): the
// waitFor-budget timeout idiom ('timeout waiting for …') and the #3818
// same-tick write-window literals ('the disabling tick must land a JSON
// write…' / 'the safety valve lands a JSON envelope…'). Load starves the
// event loop past the fixed ~5s/400ms budgets while the mechanism under test
// is intact. One full retry, exit 0 only if green — a DETERMINISTIC break (a
// genuinely dead fallback path) reproduces on the retry and still fails, so
// no regression can be masked. The victim budgets are ALSO widened in their
// own files (tests/issue760-percall-conversation.test.ts,
// tests/storage-full-flip.test.ts) — classifier and widening are belt and
// suspenders, not alternatives.
import { execFileSync, spawn } from "node:child_process";
import { LIVE_FILES } from "./live-files.mjs";
import { allIsolatedRunsDeterministic, classifyPhaseFailure, describeDrainPass, describeRetryOutcome, extractDrainCancelledTests, shouldDrainPass } from "./ci-failure-shapes.mjs";
import {
    DEFAULT_SILENCE_MS,
    DEFAULT_TEST_TIMEOUT_MS,
    armInactivityWatchdog,
    parseMsEnv,
} from "./ci-watchdog.mjs";
import { partitionAll as partitionFiles } from "./ci-shard-partition.mjs";
import { readdirSync, readFileSync } from "node:fs";
import { freemem, loadavg, totalmem } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const testsDir = join(root, "tests");

// Process-spawning suites (grep ground truth: spawn/exec*/child_process/Worker
// references below). Conservative by design — a false positive just costs a
// registration entry; an unregistered spawner fails the job by design. New
// spawning suites MUST be added here after reviewing their concurrency
// assumptions.
// LIVE_FILES lives in scripts/live-files.mjs so the zone-slot preload can
// share the exact same table (#3182: per-file zone port bands).

const SPAWN_RE = /\bspawn[A-Za-z]*\s*\(|child_process|execFile|execSync|spawnSync|new Worker\(/;

const allFiles = readdirSync(testsDir)
    .filter((f) => f.endsWith(".test.ts"))
    .sort()
    .map((f) => `tests/${f}`);

const baseToFile = new Map(allFiles.map((f) => [f.split("/").pop(), f]));

function die(msg) {
    console.error(`::error::${msg}`);
    console.error(`[ci-tests] ${msg}`);
    process.exit(1);
}

// #3143: shard parsing + balanced partitioning. CI_TEST_SHARD="i/N" selects this
// leg's slice; absent means "run everything" (local / back-compat, unchanged).
// The partition is DETERMINISTIC and TOTAL: every file lands in exactly ONE
// shard, so the union of all shards == allFiles and NOTHING is ever skipped.
// Same input => same partition; a newly-added file only re-partitions the
// bins, it never drops another. Since #4360 the weight is the file's MEASURED
// duration (scripts/ci-shard-partition.mjs + ci-shard-weights.json; new files
// fall back to line-count × msPerLineFallback) — line-count balancing proved
// blind to process-spawning suites and produced 5min..37min legs out of
// "perfectly balanced" byte counts.
function parseShard() {
    const raw = (process.env.CI_TEST_SHARD ?? "").trim();
    if (raw === "") return null;
    const m = raw.match(/^(\d+)\s*\/\s*(\d+)$/);
    if (!m) die(`CI_TEST_SHARD must look like "<i>/<N>" (got "${raw}")`);
    const i = Number(m[1]);
    const n = Number(m[2]);
    if (n < 1 || i < 1 || i > n) die(`CI_TEST_SHARD "${raw}" out of range (need 1 <= i <= N)`);
    return { i, n };
}

// Weighted LPT lives in scripts/ci-shard-partition.mjs (unit-tested via its
// .d.mts; this script has top-level side effects and cannot be imported).
function partitionAll(files, n) {
    return partitionFiles(files, n);
}

for (const f of LIVE_FILES) {
    if (!allFiles.includes(f)) die(`LIVE_FILES entry ${f} does not exist`);
}
const unregistered = allFiles.filter(
    (f) => !LIVE_FILES.includes(f) && SPAWN_RE.test(readFileSync(join(root, f), "utf8")),
);
if (unregistered.length > 0) {
    die(
        `process-spawning test files missing from LIVE_FILES in scripts/live-files.mjs: ` +
            `${unregistered.join(", ")}. Register them there after reviewing their ` +
            `concurrency assumptions (#1248).`,
    );
}

// #3143: select this leg's slice AFTER the global tripwire above (which still scans
// the FULL set in every shard, so an unregistered spawner fails whichever shard you
// inspect). Unsharded => the whole suite, exactly as before.
const shard = parseShard();
let selectedFiles = allFiles;
if (shard) {
    selectedFiles = partitionAll(allFiles, shard.n)[shard.i - 1];
    console.log(
        `[ci-tests] shard ${shard.i}/${shard.n}: ${selectedFiles.length}/${allFiles.length} files ` +
            `(union of all shards == allFiles — nothing skipped)`,
    );
}

// Parity with the old `npm test` step: its pretest hook builds kernel/ and
// pi-subagents/ dist bundles that the suites import. On Windows npm is a .cmd
// batch file, which CreateProcess cannot exec directly (EINVAL) — route it
// through cmd.exe via shell:true; the args are fixed literals, so there is no
// quoting surface.
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
console.log("[ci-tests] pretest (kernel + pi-subagents build)");
execFileSync(npmCmd, ["run", "pretest"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });

// Loader chain the suites depend on (storage-baseline preload #2671/#2803,
// hermetic data roots #5107, CI zone-slot ports #3182, then tsx, then the
// egress-store preload #8949 — last because it imports src/*.ts and needs the
// tsx loader). Shared by the main phase and the isolated diagnostic re-run so
// the latter sees the SAME environment as the in-phase run.
const PRELOAD_ARGS = ["--import", "./tests/preload-storage-baseline.mjs", "--import", "./tests/preload-test-env.mjs", "--import", "./tests/preload-zone-slot.mjs", "--import", "tsx", "--import", "./tests/preload-egress-store.mjs"];

const MAX_CAPTURE = 32 * 1024 * 1024; // bound in-memory capture; real runs are MB-scale

// #7819 stopgap knobs (env-overridable for local experiments; CI runs the
// 15-minute defaults). TEST_TIMEOUT_MS bounds any SINGLE test via
// --test-timeout (node cancels the stuck test itself; the failureType lands
// on the test entry on 24+, on the file entry on 22.24.0 — both handled),
// paired with --test-force-exit (flag verified on node 22/24/25) so the
// runner exits right after the timeout entry instead of lingering on leaked
// handles — the hang tail collapses from ~30min to ~15min. The silence
// watchdog stays as the backstop for hangs the per-test bound cannot see
// (module load, pre-test hooks, runner-level stalls).
// WATCHDOG_SILENCE_MS bounds a SILENT phase: zero
// output for the whole window => the shard is hung, not slow (#7819 shows
// TAP stopping 3-6min in while every other leg finishes in 7-23min) =>
// snapshot the process tree, name the stuck shard file(s) from the live
// worker cmdlines, kill, hard-fail WITHOUT retry (the hang reproduces).
const TEST_TIMEOUT_MS = parseMsEnv(process.env.CI_TEST_TIMEOUT_MS, DEFAULT_TEST_TIMEOUT_MS, "CI_TEST_TIMEOUT_MS");
// #2816 pinned c=4; 2026-12-27 raised the default to 6 — 4-core sandbox A/B on a
// 60-file non-LIVE subset measured c=6 at 1.42x c=4 (167s -> 118s), the same
// inflection the shard re-split (ci.yml ubuntu /6, windows /10) is priced on.
// Env-overridable with the same loud-fallback discipline as parseMsEnv (a typo
// must not silently halve throughput or spawn a thread bomb).
function parseConcurrencyEnv(raw, fallback, name) {
    if (raw === undefined || String(raw).trim() === "") return fallback;
    const s = String(raw).trim();
    if (!/^\d+$/.test(s) || Number(s) < 1) {
        console.error(`[ci-tests] ${name}="${raw}" is not a positive integer — using ${fallback}`);
        return fallback;
    }
    return Number(s);
}
const TEST_CONCURRENCY = parseConcurrencyEnv(process.env.CI_TEST_CONCURRENCY, 6, "CI_TEST_CONCURRENCY");
const WATCHDOG_SILENCE_MS = parseMsEnv(
    process.env.CI_TEST_WATCHDOG_MS,
    DEFAULT_SILENCE_MS,
    "CI_TEST_WATCHDOG_MS",
);

function runNodeTest(files, concurrency, label) {
    const t0 = Date.now();
    console.log(`[ci-tests] ${label}: ${files.length} files, concurrency=${concurrency}`);
    return new Promise((resolve) => {
        const child = spawn(
            process.execPath,
            [
                ...PRELOAD_ARGS,
                "--test",
                "--test-concurrency",
                String(concurrency),
                "--test-timeout",
                String(TEST_TIMEOUT_MS),
                // #7819 review: a cancelled-by-timeout test can leave a leaked
                // handle that keeps the worker (and runner) alive forever; this
                // makes the runner exit right after the timeout entry instead.
                "--test-force-exit",
                "--test-reporter=tap",
                ...files,
            ],
            { cwd: root },
        );
        const out = [];
        const err = [];
        let outLen = 0;
        let errLen = 0;
        // #7819: the silence watchdog runs for the whole phase. Any output
        // (stdout OR stderr) re-arms it; when it fires it snapshots the tree,
        // names the stuck file(s), kills, and writes the diagnosis to the job
        // log. state.stalled is the verdict the caller reads at close time.
        const watchdog = armInactivityWatchdog({
            label,
            child,
            files,
            silenceMs: WATCHDOG_SILENCE_MS,
            getOutLines: () => Buffer.concat(out).toString("utf8").split(/\r?\n/),
        });
        child.stdout.on("data", (d) => {
            watchdog.markOutput();
            if (outLen < MAX_CAPTURE) {
                out.push(d);
                outLen += d.length;
            }
            process.stdout.write(d);
        });
        child.stderr.on("data", (d) => {
            watchdog.markOutput();
            if (errLen < MAX_CAPTURE) {
                err.push(d);
                errLen += d.length;
            }
            process.stderr.write(d);
        });
        child.on("error", (e) => {
            watchdog.stop();
            console.error(`[ci-tests] ${label}: spawn error: ${e.message}`);
            resolve({ code: -1, signal: null, out: "", err: "", ms: Date.now() - t0, watchdog: { stalled: false } });
        });
        child.on("close", async (code, signal) => {
            watchdog.stop();
            await watchdog.done(); // never resolve before the diagnosis has landed
            resolve({
                code,
                signal,
                out: Buffer.concat(out).toString("utf8"),
                err: Buffer.concat(err).toString("utf8"),
                ms: Date.now() - t0,
                watchdog: watchdog.state,
            });
        });
    });
}

function resourceSnapshot() {
    const mi = (n) => `${Math.round(n / 1048576)}MiB`;
    return (
        `freemem=${mi(freemem())} totalmem=${mi(totalmem())} ` +
        `loadavg=${loadavg().map((x) => x.toFixed(2)).join("/")} ` +
        `node=${process.version} platform=${process.platform}/${process.arch}`
    );
}

function runIsolated(fileRel) {
    const t0 = Date.now();
    console.log(`[ci-tests] DIAGNOSTIC isolated re-run (serial): ${fileRel} — full output below`);
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [...PRELOAD_ARGS, "--test", "--test-timeout", String(TEST_TIMEOUT_MS), "--test-force-exit", "--test-reporter=tap", fileRel], { cwd: root });
        const watchdog = armInactivityWatchdog({
            label: `isolated re-run ${fileRel}`,
            child,
            files: [fileRel],
            silenceMs: WATCHDOG_SILENCE_MS,
            getOutLines: () => [],
        });
        child.stdout.on("data", (d) => {
            watchdog.markOutput();
            process.stdout.write(d);
        });
        child.stderr.on("data", (d) => {
            watchdog.markOutput();
            process.stderr.write(d);
        });
        child.on("error", (e) => {
            watchdog.stop();
            console.error(`[ci-tests] isolated re-run ${fileRel}: spawn error: ${e.message}`);
            resolve({ code: -1, signal: null, ms: Date.now() - t0, watchdog: { stalled: false } });
        });
        child.on("close", async (code, signal) => {
            watchdog.stop();
            await watchdog.done();
            resolve({ code, signal, ms: Date.now() - t0, watchdog: watchdog.state });
        });
    });
}

(async () => {
    const first = await runNodeTest(selectedFiles, TEST_CONCURRENCY, "all");
    // #7819: the silence watchdog killed a HUNG shard (zero output for the
    // whole window; the diagnosis above names the stuck shard file(s)). A hang
    // is deterministic (#7819: same files, same shards, days apart, both
    // OSes) — retrying would burn another full window to reproduce it, so
    // this fails hard WITHOUT the bounded retry. Checked BEFORE the exit-code
    // branch (review finding): a watchdog fire that races a legitimate exit-0
    // must NOT go green with a misleading ::error:: WATCHDOG annotation.
    if (first.watchdog?.stalled === true) {
        console.error(
            "[ci-tests] HUNG SHARD: the silence watchdog (#7819) killed this phase — zero output for " +
                `${Math.round(WATCHDOG_SILENCE_MS / 1000)}s; see the diagnosis above for the stuck shard file(s). ` +
                "Failing WITHOUT auto-retry: the hang reproduces, a retry only burns another window.",
        );
        process.exit(1);
    }
    if (first.code === 0) {
        console.log(`[ci-tests] all ok in ${(first.ms / 1000).toFixed(1)}s`);
        return;
    }
    console.error(`[ci-tests] all FAILED after ${(first.ms / 1000).toFixed(1)}s (exit=${first.code} signal=${first.signal})`);
    console.error(`[ci-tests] resource snapshot: ${resourceSnapshot()}`);
    const errTrim = first.err.replace(/\s+/g, " ").trim();
    if (errTrim) {
        console.error(
            `[ci-tests] child stderr captured (${first.err.length} chars) — may carry a V8/native fatal (e.g. OOM 'Reached heap limit'): ` +
                `${errTrim.slice(0, 2000)}`,
        );
    } else {
        console.error(
            "[ci-tests] child wrote nothing to stderr (node --test reports test failures on the TAP stdout above; nothing extra to surface here)",
        );
    }
    const verdict = classifyPhaseFailure(first.out, baseToFile);
    // #7819: the per-test bound (--test-timeout) fired — a test hung and node
    // cancelled it. Same logic: deterministic, never retried, and read BEFORE
    // any drain-shape logic so a timeout's cancelled tail (fail=0/cancelled>0
    // — the #3665 drain signature) can never be drained green by #4212's
    // DRAIN-PASS on a merge gate.
    if (verdict.kind === "test-timeout") {
        console.error(
            `[ci-tests] HUNG TEST (#7819): ${verdict.count} test(s) exceeded --test-timeout (${Math.round(
                TEST_TIMEOUT_MS / 1000,
            )}s): ${verdict.names.join(", ")}. A hang is deterministic — failing WITHOUT auto-retry.`,
        );
        process.exit(1);
    }
    if (verdict.kind === "concrete") {
        console.error(
            "[ci-tests] failure carries concrete sub-test assertions (not the #3029 swallowed 'test failed' shape, " +
                "not the #3665 fail-0/cancelled>0 drain shape, not the #4347 teardown-lock shape, " +
                "not the #4161 timing-window shape, not the #7819 test-timeout shape) -> failing WITHOUT " +
                "auto-retry so a real regression is never masked.",
        );
        process.exit(first.code ?? 1);
    }
    if (verdict.kind === "swallowed") {
        console.error(
            `[ci-tests] swallowed file-level failure(s) — zero subtests, payload only 'test failed': ` +
                `${verdict.files.join(", ")} (#3029)`,
        );
        const isolatedResults = [];
        for (const rel of verdict.files) {
            const r = await runIsolated(rel);
            isolatedResults.push(r);
            console.error(
                `[ci-tests] isolated re-run ${rel}: exit=${r.code} signal=${r.signal} (${(r.ms / 1000).toFixed(1)}s) -> ` +
                    (r.watchdog?.stalled === true
                        ? "HUNG in isolation too — the watchdog killed it (#7819)"
                        : r.code === 0
                          ? "PASSED in isolation (transient / concurrency flake likely)"
                          : "REPRODUCED in isolation (deterministic break)"),
            );
        }
        // The isolated re-runs already proved every failure deterministic: the
        // bounded full-phase retry below could only reproduce the same failures
        // while burning another full shard window. Fail hard WITHOUT it; mixed
        // results (a PASSED flake candidate, spawn error, signal kill) fall
        // through and keep the one bounded retry (allIsolatedRunsDeterministic).
        if (allIsolatedRunsDeterministic(isolatedResults)) {
            console.error(
                "[ci-tests] every swallowed file REPRODUCED (or re-hung) in isolation -> deterministic break; " +
                    "failing WITHOUT the full-phase retry — it could only reproduce the same failures " +
                    "(the #3029 isolated re-runs above already proved determinism).",
            );
            process.exit(1);
        }
    } else if (verdict.kind === "cancelled-drain") {
        const c = verdict.counts;
        console.error(
            `[ci-tests] TAP tail pass=${c.pass} fail=${c.fail} cancelled=${c.cancelled}: zero assertion failures — ` +
                `every loss is an event-loop-drain cancellation ('Promise resolution is still pending but the event ` +
                `loop has already resolved'). Infrastructure-level drain (runner contamination or deterministic ` +
                `in-process hang), not an assertion regression (#3665).`,
        );
    } else if (verdict.kind === "timing-window") {
        console.error(
            `[ci-tests] all ${verdict.timing} failing subtest(s) carry strict timing-assertion signatures ` +
                `(waitFor-budget 'timeout waiting for …' timeouts or #3818 same-tick write-window literals): the ` +
                `#4161 family — windows-latest runner load starves the event loop past the fixed budget while the ` +
                `mechanism under test is intact. A deterministic break still reproduces on the retry and fails.`,
        );
    } else {
        console.error(
            `[ci-tests] all ${verdict.locks} failing subtest(s) are teardown-path transient OS locks ` +
                `(EBUSY/EPERM/... on unlink/rmdir through rimraf): the #2799/#2908 family — an external ` +
                `AV/indexer hold on freshly-written files outliving the tests/tmp-rm.ts retry ladder, never an ` +
                `assertion regression (#4347).`,
        );
    }
    const retryIssue = { swallowed: "#3029", "cancelled-drain": "#3665", "cleanup-lock": "#4347", "timing-window": "#4161" }[verdict.kind];
    console.error(`[ci-tests] retrying full phase once to confirm flake (${retryIssue})`);
    const retry = await runNodeTest(selectedFiles, TEST_CONCURRENCY, "all (retry)");
    // #7819: same hard-fail as the first phase — a watchdog-killed retry is a
    // reproduced hang, not a flake.
    if (retry.watchdog?.stalled === true) {
        console.error(
            "[ci-tests] HUNG SHARD on the retry too: the silence watchdog (#7819) killed this phase — the " +
                "hang reproduces on this runner AND this code. See the diagnosis above; failing without further retry.",
        );
        process.exit(1);
    }
    if (retry.code === 0) {
        const firstSummary =
            verdict.kind === "swallowed"
                ? `failed on ${verdict.files.join(", ")}`
                : verdict.kind === "cancelled-drain"
                  ? `lost ${verdict.counts.cancelled} tests to event-loop drain`
                  : verdict.kind === "timing-window"
                    ? `hit ${verdict.timing} strict timing-window assertion(s)`
                    : `hit ${verdict.locks} transient teardown lock(s)`;
        console.log(
            `[ci-tests] FLAKE CONFIRMED: first run ${firstSummary}, full retry green in ${(retry.ms / 1000).toFixed(1)}s ` +
                `-> treating as transient (#3029/#3665/#4347/#4161). If it recurs, check ` +
                `node${process.version.replace(/^v/, "").split(".")[0]}-${process.platform} + tsx load ` +
                `+ concurrency=${TEST_CONCURRENCY} (see snapshot above).`,
        );
        process.exit(0);
    }
    // The retry ran on the SAME runner: its failure shape decides the verdict.
    // A reproduced drain signature is a persistent infrastructure condition, NOT
    // a code regression — the old fixed "genuine failure" line mislabelled it
    // (#3665 round-2 log). Reclassify before printing the conclusion.
    const retryVerdict = classifyPhaseFailure(retry.out, baseToFile);
    // #4212 (#3665 round 3): twice-drained + merge-gating event = zero
    // assertion failures on both attempts on this runner — pass with a loud
    // warning instead of blocking merges on a runner-pool condition no repo
    // change can fix. push/schedule/dispatch (fresh-runner probes), local runs
    // (no GITHUB_EVENT_NAME), and every non-drain shape fail exactly as before.
    const eventName = process.env.GITHUB_EVENT_NAME ?? "";
    if (shouldDrainPass(verdict, retryVerdict, eventName)) {
        const cancelledTests = extractDrainCancelledTests(retry.out);
        console.error(
            `::warning::DRAIN-PASS (#3665/#4212): both attempts on this runner lost tests to event-loop ` +
                `drain with ZERO assertion failures — merge gate not blocked. Cancelled: ` +
                `${cancelledTests.join("; ") || "see TAP above"}`,
        );
        console.error(`[ci-tests] ${describeDrainPass(verdict, retryVerdict, cancelledTests, eventName)}`);
        process.exit(0);
    }
    console.error(
        `[ci-tests] full retry also FAILED (exit=${retry.code} signal=${retry.signal}) -> ` +
            describeRetryOutcome(retryVerdict),
    );
    process.exit(retry.code ?? 1);
})().catch((e) => {
    console.error(`[ci-tests] runner crashed: ${e && e.stack ? e.stack : e}`);
    process.exit(1);
});
