// #8167: two bili instances on one sessions dir corrupted the production
// index.db (12-02 incident). Two fixes under test here:
//
// 1. Lockfile discipline (src/storage/store.ts): the <db>.lock file records
//    the FIRST live writer. A later opener must NOT overwrite the live first
//    writer's record (old code re-stamped the file with its own pid on every
//    open, so the "who exists" record tracked the LAST writer), and a close
//    may only unlink a lockfile that still records OUR pid — the first
//    writer owns the file's lifetime. Both directions asserted, per gate
//    discipline (#3617).
//
// 2. Test isolation (src/persist.ts defaultDir guard): a `node --test` child
//    process running a test file must never resolve the ambient (inherited)
//    XDG sessions dir — that is exactly how the incident's test instance
//    opened the live production index.db. The guard fires only inside the
//    test runner (NODE_TEST_CONTEXT set + argv[1] is a test file) and only
//    when no explicit channel (BILI_SESSIONS_DIR / config sessions.dir /
//    opts.dir) is set; spawned bili children (argv[1] = dist/index.js) and
//    any non-test entry are untouched. Truth table below.
import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

/** Two real processes, one db: the only way to exercise cross-process lock
 *  ownership (two stores in one process share process.pid and cannot
 *  distinguish the writers). Protocol: the child opens the store, writes
 *  ready-<tag> (its pid), then closes and exits when close-<tag> appears. */
const CHILD = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const { UnifiedStore } = await import("./src/storage/store.ts");
const dir = process.env.BILI_T8167_DIR;
const tag = process.env.BILI_T8167_TAG;
const store = UnifiedStore.open(join(dir, "index.db"));
writeFileSync(join(dir, \`ready-\${tag}\`), String(process.pid));
for (;;) {
    if (existsSync(join(dir, \`close-\${tag}\`))) {
        store.close();
        process.exit(0);
    }
    await new Promise((r) => setTimeout(r, 50));
}
`;

function spawnChild(dir: string, tag: string): ChildProcess {
    return spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", CHILD], {
        cwd: ROOT,
        env: { ...process.env, BILI_T8167_DIR: dir, BILI_T8167_TAG: tag },
        stdio: ["ignore", "ignore", "ignore"],
    });
}

async function waitFor(cond: () => boolean, ms: number, what: string): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < ms) {
        if (cond()) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${what}`);
}

function exitOf(ch: ChildProcess): Promise<number> {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("child did not exit in time")), 40000);
        ch.on("exit", (code) => {
            clearTimeout(t);
            resolve(code ?? -1);
        });
        ch.on("error", (err) => {
            clearTimeout(t);
            reject(err);
        });
    });
}

function lockPid(lockPath: string): number {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
    assert.ok(typeof parsed.pid === "number", `lockfile ${lockPath} carries a numeric pid`);
    return parsed.pid as number;
}

test("#8167: lockfile lifetime is the first writer's — no overwrite on open, no foreign unlink on close", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8167-"));
    const lock = path.join(dir, "index.db.lock");
    const children: ChildProcess[] = [];
    t.after(() => {
        for (const ch of children) {
            try {
                ch.kill("SIGKILL");
            } catch {
                /* already gone */
            }
        }
        rmSync(dir, { recursive: true, force: true });
    });

    const ch1 = spawnChild(dir, "1");
    children.push(ch1);
    await waitFor(() => existsSync(path.join(dir, "ready-1")), 60000, "first writer to open the store");
    const pid1 = Number(readFileSync(path.join(dir, "ready-1"), "utf8"));
    assert.equal(lockPid(lock), pid1, "first writer stamps the lockfile");

    const ch2 = spawnChild(dir, "2");
    children.push(ch2);
    await waitFor(() => existsSync(path.join(dir, "ready-2")), 60000, "second writer to open the store");
    // Point 2: the later opener must NOT overwrite the live first writer's
    // existence record (the old code re-stamped the file with its own pid).
    assert.equal(lockPid(lock), pid1, "second opener left the first writer's lock record in place (#8167)");

    // Point 1: the LATER writer exits first — it must not unlink a lockfile
    // that records someone else's pid.
    writeFileSync(path.join(dir, "close-2"), "1");
    const code2 = await exitOf(ch2);
    assert.equal(code2, 0, "second writer exited cleanly");
    assert.ok(existsSync(lock), "later writer's close left the first writer's lockfile in place");
    assert.equal(lockPid(lock), pid1, "lockfile still records the first writer after the later writer exited");

    // Point 3: the first writer owns the file's lifetime — its own exit
    // removes its own record.
    writeFileSync(path.join(dir, "close-1"), "1");
    const code1 = await exitOf(ch1);
    assert.equal(code1, 0, "first writer exited cleanly");
    assert.ok(!existsSync(lock), "first writer's close removed its own lock record");
});

test("#8167/#4175: a stale lock (dead pid) is still taken over by the next opener", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8167-stale-"));
    const lock = path.join(dir, "index.db.lock");
    let child: ChildProcess | undefined;
    t.after(() => {
        try {
            child?.kill("SIGKILL");
        } catch {
            /* already gone */
        }
        rmSync(dir, { recursive: true, force: true });
    });

    // 999999999 > any realistic pid_max: process.kill(pid, 0) yields ESRCH,
    // i.e. dead, on every platform this repo supports.
    writeFileSync(lock, JSON.stringify({ pid: 999999999, boot: Date.now() }));
    child = spawnChild(dir, "1");
    await waitFor(() => existsSync(path.join(dir, "ready-1")), 60000, "opener to take over the stale lock");
    const pid1 = Number(readFileSync(path.join(dir, "ready-1"), "utf8"));
    assert.equal(lockPid(lock), pid1, "stale lock (dead pid) was taken over");
    writeFileSync(path.join(dir, "close-1"), "1");
    assert.equal(await exitOf(child), 0);
    assert.ok(!existsSync(lock), "own record removed on close");
});

test("#8167 point 5: test-runner guard truth table — ambient XDG never resolves to production under node --test", async () => {
    const { _defaultDirForTest } = await import("../src/persist.js");
    const saved = {
        ntc: process.env.NODE_TEST_CONTEXT,
        argv1: process.argv[1],
        bsd: process.env.BILI_SESSIONS_DIR,
        xdgData: process.env.XDG_DATA_HOME,
        xdgConfig: process.env.XDG_CONFIG_HOME,
    };
    const fakeXdgData = mkdtempSync(path.join(os.tmpdir(), "bili-8167-xdg-"));
    const fakeXdgConfig = mkdtempSync(path.join(os.tmpdir(), "bili-8167-xdgcfg-"));
    try {
        process.env.XDG_DATA_HOME = fakeXdgData;
        process.env.XDG_CONFIG_HOME = fakeXdgConfig;
        delete process.env.BILI_SESSIONS_DIR;
        process.argv[1] = path.join(HERE, "issue8167-lock-lifecycle.test.ts");
        process.env.NODE_TEST_CONTEXT = "child-v8";

        // (a) runner + test-file entry + no explicit channel → throwaway root
        let r = _defaultDirForTest();
        assert.equal(r.guard, true, "guard fires inside the test runner with no explicit channel");
        assert.ok(
            r.dir.startsWith(os.tmpdir() + path.sep) && r.dir.includes("bili-test-store-"),
            `guard dir is a throwaway tmp root, got ${r.dir}`,
        );

        // (b) explicit BILI_SESSIONS_DIR always wins over the guard
        process.env.BILI_SESSIONS_DIR = path.join(fakeXdgData, "explicit");
        r = _defaultDirForTest();
        assert.equal(r.guard, false, "explicit BILI_SESSIONS_DIR disables the guard");
        assert.equal(r.dir, process.env.BILI_SESSIONS_DIR);
        delete process.env.BILI_SESSIONS_DIR;

        // (c) spawned CLI shape (argv[1] = dist/index.js) → guard off even in
        //     runner context: e2e/CLI children must resolve their env as-is
        process.argv[1] = path.join(ROOT, "dist", "index.js");
        r = _defaultDirForTest();
        assert.equal(r.guard, false, "non-test entry (dist/index.js) does not trigger the guard");
        assert.equal(r.dir, path.join(fakeXdgData, "billion-context", "sessions"), "ambient XDG resolution unchanged when the guard is off");

        // (d) direct file run without the test runner → guard off (the guard
        //     targets the node --test runner specifically)
        delete process.env.NODE_TEST_CONTEXT;
        process.argv[1] = path.join(HERE, "issue8167-lock-lifecycle.test.ts");
        r = _defaultDirForTest();
        assert.equal(r.guard, false, "no NODE_TEST_CONTEXT: guard off");
    } finally {
        process.env.NODE_TEST_CONTEXT = saved.ntc;
        process.argv[1] = saved.argv1;
        process.env.BILI_SESSIONS_DIR = saved.bsd;
        process.env.XDG_DATA_HOME = saved.xdgData;
        process.env.XDG_CONFIG_HOME = saved.xdgConfig;
        rmSync(fakeXdgData, { recursive: true, force: true });
        rmSync(fakeXdgConfig, { recursive: true, force: true });
    }
});
