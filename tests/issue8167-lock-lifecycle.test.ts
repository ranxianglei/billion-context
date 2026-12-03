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
//
// 3. Class-conditional hard exit (src/storage/store.ts close()): only a
//    store at the machine-global sessions dir (the one path another bili
//    process can target) skips the kernel close — a kernel close of a
//    shared WAL connection can unlink a live peer's -wal/-shm, and the
//    "am I the last connection?" test is unknowable from the app. Stores on
//    any private path keep the normal close (releases the handle: Windows
//    cannot delete a pinned file, #2771/#4347). Both classes asserted below.
import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.js";
import { UnifiedStore } from "../src/storage/store.js";
import { openSqliteDatabase } from "../src/storage/driver.js";
import { dataDir } from "../src/paths.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

/** Minimal full session shape for ingestSession (mirrors
 *  tests/storage-active-block-count.test.ts). */
function seed8167(id: string): LegacySessionLike {
    const messages = Array.from({ length: 4 }, (_, i) => ({ id: `m${i}`, role: "user" as const, contentType: "text" as const, text: `original ${i}`, ts: 1000 + i }));
    const blocks: LegacySessionLike["state"]["blocks"] = messages.map((message, i) => ({
        blockId: `b${i}`, runId: "r1", tier: 1, summary: `summary ${i}`, directMessageIds: [message.id],
        effectiveMessageIds: [message.id], directBlockIds: [], compressedTokens: 1, createdAt: 1,
        survivedCount: 0, generation: "young", active: i % 2 === 0,
    }));
    return {
        id, createdAt: 1, lastSeen: 2, meta: {}, stats: {}, metadata: {},
        state: { blocks, nextBlockId: 5, nextRunId: 2, messageRefs: { byRaw: {}, byRef: {} } },
        blockContents: new Map(blocks.map((block, i) => [block.blockId, {
            full: { text: `full ${i}`, count: 1 }, one: { text: `one ${i}`, count: 1 },
        }])), lastMessages: messages, lastMessagesFolded: false,
    };
}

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
        process.env.XDG_CONFIG_HOME = fakeXdgConfig;
        delete process.env.BILI_SESSIONS_DIR;
        process.argv[1] = path.join(HERE, "issue8167-lock-lifecycle.test.ts");
        process.env.NODE_TEST_CONTEXT = "child-v8";

        // (a) runner + test-file entry + no explicit channel + AMBIENT XDG
        //     (XDG_DATA_HOME unset → fallback root under $HOME, outside tmp)
        //     → throwaway root: this is the incident's exact vector
        delete process.env.XDG_DATA_HOME;
        let r = _defaultDirForTest();
        assert.equal(r.guard, true, "guard fires inside the test runner with no explicit channel and an ambient XDG root");
        assert.ok(
            r.dir.startsWith(os.tmpdir() + path.sep) && r.dir.includes("bili-test-store-"),
            `guard dir is a throwaway tmp root, got ${r.dir}`,
        );

        // (a2) XDG_DATA_HOME pointing at the test's OWN mkdtemp home (the
        //      standard self-isolation pattern, e.g. the #4804/#2180
        //      web-sessions families) → the guard stands down: the placement
        //      is deliberate, the default resolves under it as-is
        process.env.XDG_DATA_HOME = fakeXdgData;
        r = _defaultDirForTest();
        assert.equal(r.guard, false, "deliberate temp XDG placement is not the ambient vector");
        // #8167 channel split: under local builds (channel "dev") the default
        // data root carries the suffix, so follow dataDir() instead of a
        // hard-coded folder name.
        assert.equal(r.dir, path.join(dataDir(), "sessions"), "default resolves under the test's own XDG home");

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
        assert.equal(r.dir, path.join(dataDir(), "sessions"), "ambient XDG resolution unchanged when the guard is off (channel-suffixed data root)");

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

test("#8167: shared-topology close() is a hard exit — the WAL survives a local close", async (t) => {
    // The machine-global sessions dir is the only path another bili process
    // can target. A store there must NEVER run the kernel's last-connection
    // close, because that close's "am I last?" test is unknowable from the
    // app and can unlink a live peer's -wal/-shm (the incident). Here no
    // peer exists — the pin is that close() is skipped at all: under the
    // pre-#8167 code this close would checkpoint AND unlink the -wal.
    // BILI_SESSIONS_DIR is pointed at a throwaway dir so the test resolves
    // the shared path identically under the preload harness AND on a
    // direct `node --test` run (never the ambient production dir).
    const sharedDir = mkdtempSync(path.join(os.tmpdir(), "bili-8167-shared-"));
    const savedBsd = process.env.BILI_SESSIONS_DIR;
    process.env.BILI_SESSIONS_DIR = sharedDir;
    const dbPath = path.join(sharedDir, "index.db");
    const wal = dbPath + "-wal";
    t.after(() => {
        process.env.BILI_SESSIONS_DIR = savedBsd;
        // The hard exit keeps the handle open until PROCESS EXIT, so on
        // Windows this dir may still be pinned — tolerate (the dir is a
        // throwaway tmp root).
        try {
            rmSync(sharedDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        } catch {
            /* pinned by the hard-exit handle until process exit */
        }
    });

    const store = UnifiedStore.open(dbPath);
    store.ingestSession(planIngest(seed8167("wal-pin")), undefined, { completeLog: true });
    assert.ok(existsSync(wal), "committed write left WAL frames behind");
    store.close();
    assert.ok(existsSync(wal), "#8167: shared-topology close() skipped the kernel close (WAL retained, no unlink path)");

    // The data survives: a later open replays the retained WAL tail.
    const store2 = UnifiedStore.open(dbPath);
    const raw = openSqliteDatabase(dbPath, "node:sqlite").db;
    const row = raw.prepare("SELECT count(*) AS n FROM blocks WHERE session_id = ?").get("wal-pin") as { n: number };
    assert.equal(row.n, 4, "WAL tail replayed on the next open");
    raw.close();
    store2.close();
});

test("#8167: a private-path store keeps the normal close — WAL reclaimed, handle released", (t) => {
    // Any store NOT at the machine-global sessions dir (tests' tmp dirs,
    // per-lane scratch) has no possible peer, so it keeps the normal
    // kernel close: last-connection checkpoint + -wal/-shm removal, and the
    // handle is released for the caller's cleanup (Windows EPERM, #2771).
    // The -wal's absence after close is the pin: under the v1 blanket
    // hard exit it would have lingered.
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8167-private-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, "index.db");
    const wal = dbPath + "-wal";

    const store = UnifiedStore.open(dbPath);
    store.ingestSession(planIngest(seed8167("private")), undefined, { completeLog: true });
    assert.ok(existsSync(wal), "committed write left WAL frames behind");
    store.close();
    assert.ok(!existsSync(wal), "#8167: private close runs the kernel last-connection close (WAL checkpointed + removed)");

    // The data landed in the main file, and the handle is really released
    // (a raw open of the same file must not see a lingering writer).
    const raw = openSqliteDatabase(dbPath, "node:sqlite").db;
    const row = raw.prepare("SELECT count(*) AS n FROM blocks WHERE session_id = ?").get("private") as { n: number };
    assert.equal(row.n, 4, "rows checkpointed into the main file");
    raw.close();
});
