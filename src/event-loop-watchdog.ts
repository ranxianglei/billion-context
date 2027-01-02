/**
 * #4762: event-loop watchdog for STANDALONE proxy processes (`bili start` and
 * everything else that goes through startServer — lane-spawned children, the
 * claude-native session proxy, …).
 *
 * Failure being guarded: a synchronous computation (observed once: a
 * ~357K-token fold-reconcile re-anchor region on a 48 MiB session) wedges the
 * single-threaded event loop while the process still HOLDS its listen socket.
 * HTTP stops answering, but the open socket makes every spawner respawn die
 * with EADDRINUSE — the zombie squats the port until someone kills it by hand
 * (the #4762 incident: 7 respawn failures over 10 minutes on Windows).
 *
 * Mechanism: a worker thread has its OWN event loop, so it keeps running while
 * the main thread spins. The main thread posts a heartbeat every 5 s; the
 * worker measures the gap and, after SOFT_WARN_MS of continuous silence, logs
 * a warning; after HARD_TIMEOUT_MS it writes a forensic line and kills the
 * WHOLE process so the spawner respawns onto the freed port. The kill is a
 * SIGKILL to its own pid, NOT process.exit(): inside a worker thread
 * process.exit() ends only the worker, so the wedged proxy used to survive its
 * own watchdog and run on unwatched. SIGKILL needs nothing from the blocked
 * main thread (a JS SIGTERM listener would never run); on Windows
 * process.kill maps to TerminateProcess. During synchronous SQLite open only,
 * rebuilding a large WAL index can outlast the deadline. The worker samples
 * index growth until that open returns. Serving uses heartbeats alone.
 *
 * Scope discipline: plugin-injection mode (dist/agent/*) never calls
 * startServer, so a wedged HOST process is never at risk of being killed by
 * this guardrail. Thresholds are deliberately hardcoded — a new config/env
 * surface for an internal safety timer is not worth the owner-gated cost.
 *
 * Degradation: if the worker cannot be spawned (restricted environments), the
 * proxy continues UNWATCHED with a single warning — availability over
 * guardrail, same posture as every other best-effort facility here.
 *
 * Forensic-line routing: the worker appends to bili.log when a file leg is
 * configured; its STDERR leg ships only when stderr is a TTY (a human terminal
 * drains by design) or when there is no file leg at all (stderr is then the
 * sole record). Rationale: Node writes to a PIPE are blocking, and a full,
 * undrained pipe never emits an error event (#5012 class) — a worker that
 * wrote its FATAL line into exactly that dead pipe would wedge ITSELF instead
 * of tripping the exit. try/catch cannot rescue a synchronous blocking write,
 * so the condition has to be structural, not defensive.
 */
import { Worker, type WorkerOptions } from "node:worker_threads";

export const WATCHDOG_HEARTBEAT_MS = 5_000;
const WATCHDOG_CHECK_INTERVAL_MS = 5_000;
export const WATCHDOG_SOFT_WARN_MS = 30_000;
export const WATCHDOG_HARD_TIMEOUT_MS = 5 * 60_000;

type WatchdogVerdict = "ok" | "warn" | "trip";

/** Pure gap→verdict mapping — the worker's tick logic, unit-testable without
 *  spawning anything. `warned` prevents re-warning on every tick. */
export function watchdogVerdict(gapMs: number, warned: boolean, softWarnMs: number, hardTimeoutMs: number): WatchdogVerdict {
    if (gapMs >= hardTimeoutMs) return "trip";
    if (gapMs >= softWarnMs && !warned) return "warn";
    return "ok";
}

interface EventLoopWatchdogHandle {
    /** Call the returned function when the synchronous SQLite open finishes. */
    watchSqliteOpen(dbPath: string): () => void;
    /** Stop heartbeating and terminate the worker. Idempotent. */
    stop(): void;
}

interface ArmEventLoopWatchdogOptions {
    /** File the worker appends forensic lines to (the configured bili.log).
     *  undefined/null = stderr only. */
    logFile?: string | null;
    version?: string;
    heartbeatMs?: number;
    softWarnMs?: number;
    hardTimeoutMs?: number;
    checkIntervalMs?: number;
    /** "exit" (production): the worker SIGKILLs its own process itself,
     *  required because a wedged main thread can never receive a message
     *  asking it to die (and process.exit() in a worker ends only the worker).
     *  "report": the worker posts {type:"trip"} and stays alive — test
     *  seam so the suite process is not killed. */
    fatalMode?: "exit" | "report";
    /** Test seam: swap the Worker constructor. */
    spawnWorker?: (code: string, opts: WorkerOptions) => Worker;
    /** Called (report mode) when the worker trips. */
    onTrip?: (gapMs: number) => void;
    /** Called once when the worker fails to spawn or dies early. */
    onSpawnFailure?: (err: unknown) => void;
    /** Test seam: pin the TTY verdict so both directions of the stderr gate
     *  run deterministically regardless of the runner's terminal. */
    stderrTty?: boolean;
}

interface WatchdogInitMsg {
    type: "init";
    logFile: string | null;
    version: string;
    softWarnMs: number;
    hardTimeoutMs: number;
    checkIntervalMs: number;
    fatalMode: "exit" | "report";
    stderrTty: boolean;
}
type WatchdogToWorker = { type: "beat" } | { type: "opening-store"; path: string } | { type: "open-finished" };
interface WatchdogTripMsg {
    type: "trip";
    gapMs: number;
}

// The worker runs as inline code (eval): dist/index.js is a SINGLE bundled
// file, so the worker cannot reference a sibling module path. It uses a
// guarded require of node:worker_threads — the parentPort global does not
// exist in eval workers (ReferenceError, verified on Node 22), so the port
// must be fetched from the module itself.
const WORKER_CODE = [
    "let parentPort = null;",
    "try { parentPort = require(\"worker_threads\").parentPort; } catch (e) {}",
    "let logFile = null;",
    "let version = \"\";",
    "let softWarnMs = 0;",
    "let hardTimeoutMs = 0;",
    "let fatalMode = \"exit\";",
    "let lastBeat = Date.now();",
    "let warned = false;",
    "let tripped = false;",
    "let timer = null;",
    "let emitStderr = false;",
    "let recovery = null;",
    "",
    "function beginRecovery(path) {",
    "  try {",
    "    const fs = require(\"fs\");",
    "    const walBytes = fs.statSync(path + \"-wal\").size;",
    "    if (walBytes < 64 * 1024 * 1024) return null;",
    "    const shm = path + \"-shm\";",
    "    const high = fs.statSync(shm, { throwIfNoEntry: false })?.size ?? 0;",
    "    return { shm, walBytes, high, start: Date.now(), progress: null, reset: false, reported: false };",
    "  } catch { return null; }",
    "}",
    "",
    "function recoveryActive(now, gap) {",
    "  if (!recovery || now - recovery.start >= 2 * 60 * 60 * 1000) return false;",
    "  let size;",
    "  try { size = require(\"fs\").statSync(recovery.shm).size; } catch { return false; }",
    // SQLite may truncate a stale -shm once before rebuilding. After the first
    // growth, a reset/replay of the same regions cannot renew the deadline.
    "  if (size < recovery.high && !recovery.reset && recovery.progress === null) {",
    "    recovery.reset = true;",
    "    recovery.high = size;",
    "  }",
    "  if (size > recovery.high) {",
    "    recovery.high = size;",
    "    recovery.progress = now;",
    "  }",
    "  if (recovery.progress === null || now - recovery.progress >= hardTimeoutMs) return false;",
    "  if (gap >= hardTimeoutMs && !recovery.reported) {",
    "    recovery.reported = true;",
    "    line(\"warn\", \"[event-loop-watchdog] WAL recovery progressing before listen; WAL bytes=\" + recovery.walBytes + \" shm bytes=\" + size + \" stall deadline=\" + fmt(hardTimeoutMs));",
    "  }",
    "  return true;",
    "}",
    "",
    "function verdict(gap) {",
    "  if (gap >= hardTimeoutMs) return \"trip\";",
    "  if (gap >= softWarnMs && !warned) return \"warn\";",
    "  return \"ok\";",
    "}",
    "",
    "function fmt(ms) {",
    "  return ms >= 1000 ? Math.round(ms / 1000) + \"s\" : ms + \"ms\";",
    "}",
    "",
    "function line(level, msg) {",
    "  const row = new Date().toISOString() + \" [\" + level + \"][v=\" + version + \"] \" + msg + \"\\n\";",
    "  try { if (logFile !== null) require(\"fs\").appendFileSync(logFile, row); } catch (e) {}",
    "  if (emitStderr) { try { process.stderr.write(row); } catch (e) {} }",
    "}",
    "",
    "function killWholeProcess() {",
    "  try { process.kill(process.pid, \"SIGKILL\"); } catch (e) {}",
    "  process.exit(1);",
    "}",
    "",
    "function tick() {",
    "  const now = Date.now();",
    "  const gap = now - lastBeat;",
    "  const active = recoveryActive(now, gap);",
    "  const v = verdict(gap);",
    "  if (v === \"warn\") {",
    "    warned = true;",
    "    const condition = recovery ? \" without WAL index growth\" : \" of continuous block\";",
    "    line(\"warn\", \"[event-loop-watchdog] main event loop silent for \" + fmt(gap) + \" (soft threshold \" + fmt(softWarnMs) + \") — self-exit after \" + fmt(hardTimeoutMs) + condition + \" (#4762)\");",
    "  } else if (v === \"trip\" && !tripped && !active) {",
    "    tripped = true;",
    "    line(\"error\", \"[event-loop-watchdog] FATAL: main event loop silent for \" + fmt(gap) + \" (hard threshold \" + fmt(hardTimeoutMs) + \") — exiting so the spawner can respawn onto the freed port (#4762)\");",
    "    try { parentPort.postMessage({ type: \"trip\", gapMs: gap }); } catch (e) {}",
    "    if (fatalMode === \"exit\") killWholeProcess();",
    "  }",
    "}",
    "",
    "if (parentPort !== null) parentPort.on(\"message\", (m) => {",
    "  if (!m || typeof m !== \"object\") return;",
    "  if (m.type === \"init\") {",
    "    logFile = typeof m.logFile === \"string\" ? m.logFile : null;",
    "    emitStderr = (logFile === null) || m.stderrTty === true;",
    "    version = String(m.version ?? \"\");",
    "    softWarnMs = Number(m.softWarnMs) || 0;",
    "    hardTimeoutMs = Number(m.hardTimeoutMs) || 0;",
    "    fatalMode = m.fatalMode === \"report\" ? \"report\" : \"exit\";",
    "    lastBeat = Date.now();",
    "    warned = false;",
    "    tripped = false;",
    "    if (timer === null) timer = setInterval(tick, Math.max(10, Number(m.checkIntervalMs) || 5000));",
    "  } else if (m.type === \"beat\" || m.type === \"opening-store\" || m.type === \"open-finished\") {",
    "    lastBeat = Date.now();",
    "    if (m.type === \"opening-store\") recovery = beginRecovery(m.path);",
    "    if (m.type === \"open-finished\") recovery = null;",
    "    warned = false;",
    "    tripped = false;",
    "  }",
    "});",
].join("\n");

export function armEventLoopWatchdog(opts: ArmEventLoopWatchdogOptions = {}): EventLoopWatchdogHandle | undefined {
    const heartbeatMs = opts.heartbeatMs ?? WATCHDOG_HEARTBEAT_MS;
    const softWarnMs = opts.softWarnMs ?? WATCHDOG_SOFT_WARN_MS;
    const hardTimeoutMs = opts.hardTimeoutMs ?? WATCHDOG_HARD_TIMEOUT_MS;
    const checkIntervalMs = opts.checkIntervalMs ?? WATCHDOG_CHECK_INTERVAL_MS;
    const fatalMode: "exit" | "report" = opts.fatalMode ?? "exit";

    let worker: Worker;
    try {
        const spawn = opts.spawnWorker ?? ((code: string, o: WorkerOptions) => new Worker(code, { ...o, eval: true }));
        worker = spawn(WORKER_CODE, {});
    } catch (err) {
        opts.onSpawnFailure?.(err);
        return undefined;
    }

    let stopped = false;
    function post(message: WatchdogToWorker): void {
        if (stopped) return;
        try {
            worker.postMessage(message);
        } catch {
            // worker already gone — nothing left to heartbeat to.
        }
    }
    const beatTimer = setInterval(() => post({ type: "beat" }), heartbeatMs);
    // #4762 review follow-up: unref like the worker below — a ref'd heartbeat
    // keeps every startServer caller (incl. all 362 test files that drive it)
    // alive forever after their last real handle closed. Retention-only change:
    // while the loop runs, beats still fire, so wedge detection is untouched.
    beatTimer.unref();

    worker.on("message", (msg: unknown) => {
        const m = msg as Partial<WatchdogTripMsg>;
        if (m && m.type === "trip" && typeof m.gapMs === "number") opts.onTrip?.(m.gapMs);
    });
    // An unhandled 'error' on a Worker THROWS — swallow it: a dead watchdog
    // worker degrades to "unwatched", never crashes the proxy.
    worker.on("error", (err) => {
        if (!stopped) opts.onSpawnFailure?.(err);
    });
    worker.on("exit", (code) => {
        if (!stopped && code !== 0 && code !== null) opts.onSpawnFailure?.(new Error(`watchdog worker exited with code ${code}`));
    });

    try {
        worker.postMessage({
            type: "init",
            logFile: opts.logFile ?? null,
            version: opts.version ?? "",
            softWarnMs,
            hardTimeoutMs,
            checkIntervalMs,
            fatalMode,
            stderrTty: opts.stderrTty ?? process.stderr.isTTY === true,
        } satisfies WatchdogInitMsg);
    } catch (err) {
        clearInterval(beatTimer);
        void worker.terminate().catch(() => {});
        opts.onSpawnFailure?.(err);
        return undefined;
    }

    // #4762 review: the safety net must not hold the process hostage — an
    // un-unref'd worker would delay a clean natural exit of a SHUTTING-DOWN
    // proxy (exit paths here end in process.exit, but availability over
    // guardrail says the watchdog degrades away rather than lingers).
    worker.unref?.();

    return {
        watchSqliteOpen(dbPath: string): () => void {
            post({ type: "opening-store", path: dbPath });
            return () => post({ type: "open-finished" });
        },
        stop(): void {
            if (stopped) return;
            stopped = true;
            clearInterval(beatTimer);
            void worker.terminate().catch(() => {});
        },
    };
}
