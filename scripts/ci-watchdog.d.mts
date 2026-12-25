// Type sidecars for scripts/ci-watchdog.mjs (#7819 stopgap) — tsconfig
// includes tests/**/*.ts and typechecks without allowJs, so every import a
// test file makes of a .mjs script needs a declaration like
// scripts/ci-failure-shapes.d.mts.

export interface ProcRecord {
    pid: number;
    ppid: number;
    elapsedSec: number | null;
    stat: string;
    args: string;
}

export interface HungFile {
    file: string;
    pid: number;
    elapsedSec: number | null;
    stat: string;
}

interface WatchdogHandle {
    /** true once the silence window fired (the kill is in flight). */
    state: { stalled: boolean };
    markOutput(): void;
    stop(): void;
    /** Resolves once the kill+diagnosis has fully landed (null until the
     *  watchdog fires; await it before reading the job-log tail). */
    done(): Promise<void> | null;
}

export const DEFAULT_SILENCE_MS: number;
export const DEFAULT_TEST_TIMEOUT_MS: number;

export function parseMsEnv(raw: string | undefined, fallback: number, name: string): number;
export function snapshotProcessTree(): Promise<ProcRecord[]>;
export function extractHungFiles(procs: ProcRecord[], selectedFiles: string[], rootPid?: number): HungFile[];
export function killProcessTree(procs: ProcRecord[], rootPid: number): Promise<number[]>;
export function formatDiagnosis(input: {
    label: string;
    silenceMs: number;
    procs: ProcRecord[];
    rootPid: number;
    hungFiles: HungFile[];
    killedPids: number[];
    tapTail?: string[];
}): string;
export function armInactivityWatchdog(input: {
    label: string;
    child: { pid?: number | undefined };
    files: string[];
    silenceMs: number;
    getOutLines: () => string[];
}): WatchdogHandle;
