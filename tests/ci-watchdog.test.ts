// #7819 stopgap: unit + E2E coverage for scripts/ci-watchdog.mjs — the CI
// hang levers: the per-test --test-timeout bound and the silent-phase
// watchdog. Gate discipline (#3617): every lever asserts BOTH directions —
// "fires when it should" AND "does NOT fire when output keeps coming".
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    DEFAULT_SILENCE_MS,
    DEFAULT_TEST_TIMEOUT_MS,
    armInactivityWatchdog,
    extractHungFiles,
    formatDiagnosis,
    killProcessTree,
    parseMsEnv,
    snapshotProcessTree,
} from "../scripts/ci-watchdog.mjs";
import type { HungFile, ProcRecord } from "../scripts/ci-watchdog.mjs";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Review finding: the windows snapshot/kill paths have never run in CI, and
// the integration guard below swallows a broken snapshot — a silent quoting
// bug would otherwise cost every windows-node24 leg ~30min of mystery
// slow-fail. This smoke assertion breaks in <2s with a clear message instead.
test("snapshotProcessTree smoke: non-empty and includes this process", async () => {
    const procs = await snapshotProcessTree();
    assert.ok(procs.length > 0, "the process snapshot must not be empty");
    assert.ok(
        procs.some((p) => p.pid === process.pid),
        "this test process must appear in its own snapshot (linux ps / windows Get-CimInstance path sanity)",
    );
});

test("defaults: 15-minute bounds on both levers", () => {
    assert.equal(DEFAULT_SILENCE_MS, 15 * 60 * 1000);
    assert.equal(DEFAULT_TEST_TIMEOUT_MS, 15 * 60 * 1000);
});

test("parseMsEnv: passes valid overrides through; falls back loudly on junk", () => {
    assert.equal(parseMsEnv("42", 1000, "CI_TEST_WATCHDOG_MS"), 42);
    assert.equal(parseMsEnv(undefined, 1000, "CI_TEST_WATCHDOG_MS"), 1000);
    assert.equal(parseMsEnv("   ", 1000, "CI_TEST_WATCHDOG_MS"), 1000);
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => {
        errs.push(args.map(String).join(" "));
    };
    try {
        assert.equal(parseMsEnv("abc", 1000, "CI_TEST_WATCHDOG_MS"), 1000);
        assert.equal(parseMsEnv("-5", 1000, "CI_TEST_WATCHDOG_MS"), 1000);
        assert.equal(parseMsEnv("1.5", 1000, "CI_TEST_WATCHDOG_MS"), 1000);
        // "0x10" must NOT slip through as 16 — Number() accepts hex and a
        // typo'd override would silently arm a 16ms watchdog (review finding).
        assert.equal(parseMsEnv("0x10", 1000, "CI_TEST_WATCHDOG_MS"), 1000);
    } finally {
        console.error = origErr;
    }
    assert.equal(errs.length, 4);
    assert.ok(errs[0].includes('CI_TEST_WATCHDOG_MS="abc" is not a positive integer'));
    assert.ok(errs[0].includes("using 1000"));
});

test("extractHungFiles: names live shard-file workers, never the root runner", () => {
    const procs: ProcRecord[] = [
        { pid: 100, ppid: 1, elapsedSec: 500, stat: "Ss", args: "node --test --test-reporter=tap tests/a.test.ts tests/b.test.ts" },
        { pid: 101, ppid: 100, elapsedSec: 480, stat: "S", args: "/usr/bin/node /repo/tests/b.test.ts" },
        { pid: 102, ppid: 100, elapsedSec: 480, stat: "S", args: "/usr/bin/node /repo/tests/a.test.ts" },
        { pid: 103, ppid: 101, elapsedSec: 479, stat: "S", args: "/repo/node_modules/.bin/esbuild --service=0.1.12 --ping=12345" },
        { pid: 104, ppid: 1, elapsedSec: 479, stat: "Z", args: "[node] <defunct>" },
    ];
    const hung: HungFile[] = extractHungFiles(procs, ["tests/a.test.ts", "tests/b.test.ts"], 100);
    assert.deepEqual(hung.map((h) => h.file).sort(), ["tests/a.test.ts", "tests/b.test.ts"]);
    assert.ok(!hung.some((h) => h.pid === 100), "the root runner lists EVERY file — it must never be named");
    assert.ok(!hung.some((h) => h.pid === 103 || h.pid === 104), "esbuild/defunct carry no shard path");
});

test("extractHungFiles: windows backslash cmdlines match too", () => {
    const procs: ProcRecord[] = [
        { pid: 1, ppid: 0, elapsedSec: null, stat: "", args: "node.exe D:\\a\\billion-context\\billion-context\\tests\\issue7013.test.ts" },
    ];
    const hung = extractHungFiles(procs, ["tests/issue7013.test.ts"], 999);
    assert.deepEqual(hung.map((h) => h.pid), [1]);
});

test("formatDiagnosis: names the stuck file, the tree, and the output tail", () => {
    const procs: ProcRecord[] = [
        { pid: 100, ppid: 1, elapsedSec: 900, stat: "Ss", args: "node --test tests/x.test.ts" },
        { pid: 101, ppid: 100, elapsedSec: 890, stat: "S", args: "node tests/x.test.ts" },
    ];
    const msg = formatDiagnosis({
        label: "all",
        silenceMs: 900000,
        procs,
        rootPid: 100,
        hungFiles: [{ file: "tests/x.test.ts", pid: 101, elapsedSec: 890, stat: "S" }],
        killedPids: [101, 100],
        tapTail: ["# Subtest: something", "ok 1 - something", ""],
    });
    assert.ok(msg.includes("::error::[ci-tests] WATCHDOG (#7819)"));
    assert.ok(msg.includes('phase "all" emitted ZERO output for 900s'));
    assert.ok(msg.includes("tests/x.test.ts"));
    assert.ok(msg.includes("pid 101"));
    assert.ok(msg.includes("ok 1 - something"));
});

test("E2E: a silent child is killed and diagnosed (#7819 main path)", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: string[] = [];
    child.stdout?.on("data", (d: Buffer) => chunks.push(d.toString()));
    const watchdog = armInactivityWatchdog({
        label: "e2e-silent",
        child,
        files: ["tests/never-emitted.test.ts"],
        silenceMs: 1500,
        getOutLines: () => chunks.join("").split("\n"),
    });
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => {
        errs.push(args.map(String).join(" "));
    };
    const closed = new Promise<void>((resolve) => {
        child.on("close", () => resolve());
    });
    try {
        await Promise.race([closed, sleep(8000).then(() => Promise.reject(new Error("watchdog never killed the silent child")))]);
        await watchdog.done();
        assert.ok(watchdog.state.stalled, "stalled flag must be set");
        assert.ok(errs.join(" | ").includes("WATCHDOG (#7819)"), "diagnosis must land in the job log");
    } finally {
        console.error = origErr;
        watchdog.stop();
        child.kill("SIGKILL");
    }
});

test("E2E: a phase that keeps emitting is NEVER killed (the other direction)", async () => {
    const child = spawn(
        process.execPath,
        ["-e", "const t = setInterval(() => process.stdout.write('tick\\n'), 200); setTimeout(() => { clearInterval(t); process.exit(0); }, 8000);"],
        { stdio: ["ignore", "pipe", "pipe"] },
    );
    const watchdog = armInactivityWatchdog({ label: "e2e-ticking", child, files: [], silenceMs: 5000, getOutLines: () => [] });
    // The wiring under test: run-ci-tests.mjs calls markOutput() on every
    // stdout/stderr chunk. The child keeps emitting PAST the 5s silence
    // window (ticks until 8s), so without that wiring the watchdog would
    // false-kill a healthy phase — this asserts the clock-reset path itself,
    // not just an early exit (review finding).
    child.stdout?.on("data", () => watchdog.markOutput());
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => {
        errs.push(args.map(String).join(" "));
    };
    try {
        const code: number | null = await new Promise((resolve) => {
            child.on("close", (c: number | null) => resolve(c));
        });
        await watchdog.done();
        assert.equal(code, 0);
        assert.equal(watchdog.state.stalled, false);
        assert.equal(errs.length, 0, "no diagnosis may fire on a live phase");
    } finally {
        console.error = origErr;
        watchdog.stop();
    }
});

test("E2E: killProcessTree SIGKILLs a real parent+child tree (posix)", async (t) => {
    if (process.platform === "win32") {
        t.skip("taskkill /F /T path — exercised on the windows CI legs");
        return;
    }
    const parent = spawn(
        process.execPath,
        [
            "-e",
            "const { spawn } = require('child_process'); const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']); console.log('CHILD:' + c.pid); setInterval(() => {}, 1000);",
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
    );
    const parentPid = parent.pid;
    assert.ok(parentPid !== undefined, "parent pid must exist after spawn");
    let childPid = 0;
    parent.stdout?.on("data", (d: Buffer) => {
        const m = d.toString().match(/CHILD:(\d+)/);
        if (m) childPid = Number(m[1]);
    });
    // Poll for the pid instead of a flat sleep: on a loaded runner, node
    // startup + fork + pipe write can exceed any fixed wait (review finding).
    const pidDeadline = Date.now() + 5000;
    while (childPid === 0 && Date.now() < pidDeadline) await sleep(50);
    assert.ok(childPid > 0, "child pid must be reported by the parent within 5s");
    const procs = await snapshotProcessTree();
    const killed = await killProcessTree(procs, parentPid);
    assert.ok(killed.includes(childPid), "the child pid must be in the killed set");
    assert.ok(killed.includes(parentPid));
    await new Promise<void>((resolve) => {
        parent.on("close", () => resolve());
    });
    let threw = false;
    try {
        process.kill(parentPid, 0);
    } catch {
        threw = true;
    }
    assert.ok(threw, "the reaped parent pid must be gone");
});

test("--test-timeout turns a handle-holding hang into a testTimeoutFailure (bounded)", async (t) => {
    const major = Number(process.versions.node.split(".")[0]);
    if (major < 22) {
        t.skip("--test-timeout needs node >= 22 (CI runs 22 and 24)");
        return;
    }
    const dir = mkdtempSync(join(tmpdir(), "ci-watchdog-timeout-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const fixture = join(dir, "hang-stuck.test.mjs");
    writeFileSync(
        fixture,
        [
            "import { test } from 'node:test';",
            "test('hangs with a leaked handle', async () => {",
            "    const keep = setInterval(() => {}, 1000);",
            "    await new Promise(() => {});",
            "    clearInterval(keep);",
            "});",
        ].join("\n") + "\n",
    );
    // Strip the runner's recursion-detection env (NODE_TEST_*): this test file
    // itself runs under "node --test", and an inner runner that inherits the
    // context refuses to run ANY file ("run() is being called recursively
    // within a test file. skipping running files.") and exits in ~20ms with
    // empty stdout. CI's real path (run-ci-tests.mjs) never has this variable;
    // stripping it keeps this test honest in both contexts.
    const innerEnv = { ...process.env };
    for (const k of Object.keys(innerEnv)) {
        if (k.startsWith("NODE_TEST")) delete innerEnv[k];
    }
    const child = spawn(process.execPath, ["--test", "--test-timeout=1500", "--test-force-exit", "--test-reporter=tap", fixture], {
        stdio: ["ignore", "pipe", "pipe"],
        env: innerEnv,
    });
    let out = "";
    child.stdout?.on("data", (d: Buffer) => {
        out += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
        out += "[stderr] " + d.toString();
    });
    // node 24 cancels the test but a leaked handle can keep the worker alive
    // (observed: the process never exits on its own); the 20s guard makes
    // this test bounded on BOTH node lineages either way.
    const childPid = child.pid;
    assert.ok(childPid !== undefined, "child pid must exist after spawn");
    // --test-force-exit makes the runner exit right after the timeout entry
    // (production parity), so on healthy node lineages the guard never fires.
    // It stays as a backstop AND exercises the kill path: a worker holding a
    // leaked handle can keep the runner alive ('close' may NEVER fire, and
    // child.kill alone orphans the worker — the exact leak this PR fights),
    // so wait on 'exit' (fires on process death regardless of stdio) and
    // kill the WHOLE tree on guard.
    const guard = setTimeout(() => {
        snapshotProcessTree()
            .then((procs) => killProcessTree(procs, childPid))
            .catch(() => {
                // Review finding: never swallow — if the snapshot path itself
                // is broken (e.g. windows quoting), kill the child directly so
                // this test stays bounded instead of hanging to the outer cap.
                try {
                    process.kill(childPid, "SIGKILL");
                } catch {
                    /* already gone */
                }
            });
    }, 20000);
    const code: number | null = await new Promise((resolve) => {
        child.on("exit", (c: number | null) => resolve(c));
    });
    clearTimeout(guard);
    // 'exit' can precede the last stdio data events; give the pipe a beat to
    // drain before asserting on the captured output.
    await sleep(1000);
    assert.ok(out.includes("failureType: 'testTimeoutFailure'"), "the timeout must surface as testTimeoutFailure: " + out.slice(0, 400));
    assert.ok(out.includes("test timed out after 1500ms"));
    if (code !== null) assert.notEqual(code, 0, "a cancelled-by-timeout run must not exit green");
});
