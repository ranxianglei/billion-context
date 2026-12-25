// #7819 stopgap — the two hang levers for the CI test phase, extracted from
// scripts/run-ci-tests.mjs so they are unit-testable without spawning the
// suite (same precedent as scripts/ci-failure-shapes.mjs and
// scripts/live-files.mjs).
//
// The symptom (#7819, open since 2026-11-26): a shard goes silent 3-6 minutes
// in and burns the FULL job timeout with zero further TAP output, on the same
// files across branches, days and both OSes, while every other leg finishes in
// 7-23 minutes. A silent shard is HUNG, not slow — and until now the only
// escape was GitHub's job timeout (90min), i.e. 1.5h of burn per hung leg on
// every PR.
//
// The two levers, both wired in run-ci-tests.mjs:
//   1. --test-timeout (DEFAULT_TEST_TIMEOUT_MS): bounds any SINGLE test. node
//      cancels the stuck test itself (failureType 'testTimeoutFailure'); the
//      TAP entry carrying that failureType is the test name on node 24+ and
//      was the file on 22.24.0 (observed) — the classifier walks back to the
//      owning not-ok line, so both shapes are handled. A leaked handle can
//      still keep a worker process alive after cancellation — which is why
//      the runner also gets --test-force-exit (flag verified on node 22/24/25):
//      the runner exits right after the timeout entry instead of lingering,
//      collapsing the worst-case hang tail from ~30min to ~15min. The
//      watchdog below remains essential for hangs the per-test bound cannot
//      see (module load, pre-test hooks, runner-level stalls) and as the
//      backstop should any future node lineage regress force-exit.
//   2. armInactivityWatchdog (DEFAULT_SILENCE_MS): bounds a SILENT phase. Zero
//      output for the whole window => snapshot the process tree, name the
//      stuck shard file(s) from the live worker cmdlines (node --test spawns
//      one worker per file and the worker's argv carries its file path), kill
//      the tree, and let the caller fail hard WITHOUT retry — the hang
//      reproduces, so a retry would burn another full window for nothing.
//
// Both defaults are env-overridable (CI_TEST_TIMEOUT_MS / CI_TEST_WATCHDOG_MS)
// for local experimentation; CI runs the 15-minute defaults. The per-test
// timeout pairs with the 'test-timeout' classification shape in
// scripts/ci-failure-shapes.mjs, which is checked FIRST so a cancelled-by-
// timeout tail (fail=0/cancelled>0 — the #3665 drain signature) can never be
// silently drained green by #4212's DRAIN-PASS on a merge-gating event.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// 15 minutes each. Evidence for the margins: the heaviest UNCAPPED measured
// shard file is ~67s (incremental-lane, ci-shard-weights.json) and the
// heaviest shard slice wall is ~20min on windows — a single test or a whole
// phase silent for 15min is >13x beyond anything legitimate. The two files
// formerly capped at 150s (dsh-native, dsh-settings-ui — stale "local-env
// hangs" from the 2026-10-23 measurement) re-measure at 9.1s and 1.2s with
// the full CI preload on 2026-12-25; the table now carries the measured
// values, and if either ever hangs again the first watchdog-enabled run
// names it instead of guessing.
export const DEFAULT_SILENCE_MS = 15 * 60 * 1000;
export const DEFAULT_TEST_TIMEOUT_MS = 15 * 60 * 1000;

const SNAPSHOT_TIMEOUT_MS = 30_000;

// Env parsing with a loud fallback: a typo'd override must not silently arm a
// 0ms watchdog (instant false kills) or disable the per-test bound.
export function parseMsEnv(raw, fallback, name) {
    if (raw === undefined || String(raw).trim() === "") return fallback;
    const s = String(raw).trim();
    // Digits-only FIRST: Number() would also accept "0x10" (=> 16 — a typo'd
    // override would silently arm a 16ms watchdog) and "1e3"; the regex keeps
    // the parser honest about what it accepts (review finding).
    if (!/^\d+$/.test(s) || Number(s) <= 0) {
        console.error(`[ci-watchdog] ${name}="${raw}" is not a positive integer of milliseconds — using ${fallback}`);
        return fallback;
    }
    return Number(s);
}

// One normalized process record across platforms:
// { pid, ppid, elapsedSec: number|null, stat: string, args: string }
// linux  — `ps -eo pid=,ppid=,etimes=,stat=,args=`
// win32  — powershell Get-CimInstance Win32_Process (elapsed/stat unavailable)
export async function snapshotProcessTree() {
    if (process.platform === "win32") {
        const script =
            'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.CommandLine)" }';
        const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
            timeout: SNAPSHOT_TIMEOUT_MS,
            maxBuffer: 64 * 1024 * 1024,
            windowsHide: true,
        });
        const procs = [];
        for (const line of stdout.split(/\r?\n/)) {
            const m = line.match(/^\s*(\d+)\|(\d+)\|(.*)$/);
            if (!m) continue;
            procs.push({ pid: Number(m[1]), ppid: Number(m[2]), elapsedSec: null, stat: "", args: (m[3] ?? "").trim() });
        }
        return procs;
    }
    const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,etimes=,stat=,args="], {
        timeout: SNAPSHOT_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
    });
    const procs = [];
    for (const line of stdout.split(/\r?\n/)) {
        const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
        if (!m) continue;
        procs.push({ pid: Number(m[1]), ppid: Number(m[2]), elapsedSec: Number(m[3]), stat: m[4], args: m[5] });
    }
    return procs;
}

// Direct + indirect children of rootPid over the ppid links (BFS).
function descendantsOf(procs, rootPid) {
    const childrenOf = new Map();
    for (const p of procs) {
        if (!childrenOf.has(p.ppid)) childrenOf.set(p.ppid, []);
        childrenOf.get(p.ppid).push(p);
    }
    const out = [];
    const seen = new Set([rootPid]);
    const queue = [...(childrenOf.get(rootPid) ?? [])];
    while (queue.length > 0) {
        const p = queue.shift();
        if (seen.has(p.pid)) continue;
        seen.add(p.pid);
        out.push(p);
        for (const c of childrenOf.get(p.pid) ?? []) queue.push(c);
    }
    return out;
}

// Which shard files are still alive in the snapshot? node --test spawns ONE
// worker per file and the worker's argv carries that file's path (verified on
// node 22 and 24), so a live worker whose argv names a shard file is the
// stuck file. The root runner is EXCLUDED — its own argv lists EVERY file.
// Tree membership is deliberately NOT required: a worker re-parented to init
// (its parent already dead) is exactly the #7819 orphan shape and must still
// be named.
export function extractHungFiles(procs, selectedFiles, rootPid) {
    const hung = [];
    for (const p of procs) {
        if (rootPid !== undefined && p.pid === rootPid) continue;
        const tokens = p.args.replace(/\\/g, "/").split(/\s+/);
        for (const fileRel of selectedFiles) {
            const base = fileRel.split("/").pop();
            const hit = tokens.some((t) => {
                const norm = t.replace(/\\/g, "/");
                return norm === fileRel || norm.endsWith("/" + fileRel) || norm === base || norm.endsWith("/" + base);
            });
            if (hit) hung.push({ file: fileRel, pid: p.pid, elapsedSec: p.elapsedSec, stat: p.stat });
        }
    }
    return hung;
}

// Kills the tree rooted at rootPid: win32 taskkill /F /T; otherwise SIGKILL
// every descendant, then the root. Pids that exited between snapshot and kill
// are skipped silently (ESRCH) — the tree is gone either way.
export async function killProcessTree(procs, rootPid) {
    if (process.platform === "win32") {
        await execFileAsync("taskkill", ["/F", "/T", "/PID", String(rootPid)], {
            timeout: SNAPSHOT_TIMEOUT_MS,
            windowsHide: true,
        });
        return [rootPid, ...descendantsOf(procs, rootPid).map((p) => p.pid)];
    }
    const killed = [];
    for (const p of descendantsOf(procs, rootPid)) {
        try {
            process.kill(p.pid, "SIGKILL");
            killed.push(p.pid);
        } catch {
            // already gone between snapshot and kill — nothing to do
        }
    }
    try {
        process.kill(rootPid, "SIGKILL");
        killed.push(rootPid);
    } catch {
        // already gone
    }
    return killed;
}

// The job-log diagnosis: what fired, how long the silence was, WHICH shard
// file(s) were stuck, the process tree at kill, and the last output lines
// before the silence. Pure — the caller owns the console.
export function formatDiagnosis({ label, silenceMs, procs, rootPid, hungFiles, killedPids, tapTail }) {
    const lines = [];
    lines.push(
        `::error::[ci-tests] WATCHDOG (#7819): phase "${label}" emitted ZERO output for ${Math.round(
            silenceMs / 1000,
        )}s — a hung shard, not a slow one. Killed the test process tree rooted at pid ${rootPid} ` +
            `(${killedPids.length} process(es) signalled).`,
    );
    if (hungFiles.length > 0) {
        lines.push("[ci-watchdog] shard file(s) whose worker was still alive at kill — the hang is IN these:");
        for (const h of hungFiles) {
            lines.push(
                `  - ${h.file}  (pid ${h.pid}${h.elapsedSec !== null ? `, alive ${h.elapsedSec}s` : ""}${
                    h.stat ? `, state ${h.stat}` : ""
                })`,
            );
        }
    } else {
        lines.push(
            "[ci-watchdog] no shard-file path found in any live cmdline — the stuck worker may have been re-parented; the tree dump below is the evidence.",
        );
    }
    const root = procs.find((p) => p.pid === rootPid);
    const tree = root ? [root, ...descendantsOf(procs, rootPid)] : descendantsOf(procs, rootPid);
    lines.push("[ci-watchdog] process tree at kill:");
    lines.push("  pid      ppid     elapsed_s  state  args");
    const cap = 60;
    for (const p of tree.slice(0, cap)) {
        const args = p.args.length > 240 ? p.args.slice(0, 240) + " …" : p.args;
        lines.push(
            `  ${String(p.pid).padEnd(8)}${String(p.ppid).padEnd(8)}${(p.elapsedSec === null ? "?" : String(p.elapsedSec)).padEnd(10)}${(p.stat || "?").padEnd(6)}${args}`,
        );
    }
    if (tree.length > cap) lines.push(`  … (${tree.length - cap} more process(es) truncated)`);
    let tail = (tapTail ?? []).filter((l) => l.trim() !== "").slice(-30);
    // Bound the block: console.error to a pipe flushes synchronously only
    // below ~64KB (uv_try_write) and process.exit() follows shortly after —
    // a pathological TAP tail (long YAML blocks) must not push the diagnosis
    // past the flush threshold (review finding). Keep the LAST ~24KB.
    let bytes = 0;
    const capped = [];
    for (let i = tail.length - 1; i >= 0; i--) {
        bytes += tail[i].length + 1;
        if (bytes > 24 * 1024 && capped.length > 0) break;
        capped.unshift(tail[i]);
    }
    tail = capped;
    if (tail.length > 0) {
        lines.push("[ci-watchdog] last 30 output lines before the silence:");
        for (const t of tail) lines.push(`  ${t}`);
    }
    return lines.join("\n");
}

// Arms the silence watchdog on a spawned `node --test` child. The caller
// marks output on every stdout/stderr byte and calls stop() once the child
// closes; when the phase goes silent for silenceMs the tree is snapshotted,
// the stuck shard file(s) are named, the tree is killed and the diagnosis
// lands in the job log. state.stalled is what the caller reads at close time
// to tell "killed while hung" from "exited on its own"; done() resolves once
// the diagnosis has fully landed (the caller awaits it before resolving, so
// the diagnosis cannot be lost behind the process exit).
export function armInactivityWatchdog({ label, child, files, silenceMs, getOutLines }) {
    const state = { stalled: false };
    let lastOutMs = Date.now();
    const tickMs = Math.min(30_000, Math.max(500, Math.floor(silenceMs / 5)));
    let firing = null;
    const timer = setInterval(() => {
        if (state.stalled || firing) return;
        const silence = Date.now() - lastOutMs;
        if (silence < silenceMs) return;
        state.stalled = true;
        firing = (async () => {
            let procs = [];
            try {
                procs = await snapshotProcessTree();
            } catch (e) {
                console.error(`[ci-watchdog] process snapshot failed: ${e && e.message ? e.message : e}`);
            }
            const hungFiles = extractHungFiles(procs, files, child.pid);
            let killedPids = [];
            try {
                killedPids = await killProcessTree(procs, child.pid);
            } catch (e) {
                console.error(`[ci-watchdog] kill failed: ${e && e.message ? e.message : e}`);
            }
            // Review finding (#7819 orphans): a worker re-parented to init IS
            // named by extractHungFiles but is NOT a descendant of the runner,
            // so killProcessTree misses it. Best-effort: kill each named
            // orphan's own tree too — on ephemeral runners it dies at job
            // teardown anyway, on self-hosted runners the leak is real.
            for (const hf of hungFiles) {
                if (killedPids.includes(hf.pid)) continue;
                try {
                    killedPids.push(...(await killProcessTree(procs, hf.pid)));
                } catch (e) {
                    console.error(`[ci-watchdog] orphan kill failed: ${e && e.message ? e.message : e}`);
                }
            }
            console.error(
                formatDiagnosis({
                    label,
                    silenceMs: silence,
                    procs,
                    rootPid: child.pid,
                    hungFiles,
                    killedPids,
                    tapTail: getOutLines(),
                }),
            );
        })();
    }, tickMs);
    timer.unref?.();
    return {
        state,
        markOutput: () => {
            lastOutMs = Date.now();
        },
        stop: () => {
            clearInterval(timer);
        },
        done: () => firing,
    };
}
