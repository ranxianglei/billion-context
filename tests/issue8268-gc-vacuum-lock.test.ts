/**
 * #8268: `bili storage gc --vacuum full` must refuse whenever ANY live writer
 * still holds `index.db` — not just the first opener whose PID happened to be
 * stamped in `<db>.lock`.
 *
 * Scenarios covered:
 *  1. First writer exits cleanly while second writer stays live → `<db>.lock`
 *     hands off to the surviving writer, `storage gc --vacuum full` refuses
 *     (CLI exit 1 + JSON `refused: true`), `--vacuum incremental` remains
 *     allowed, and once the survivor exits full gc succeeds with all `.lock`
 *     files removed.
 *  2. First writer dies uncleanly (`SIGKILL`, leaving a dead PID in `<db>.lock`)
 *     while second writer stays live → per-handle lease file keeps the survivor
 *     visible, `storage gc --vacuum full` refuses with the survivor's PID (and
 *     heals `<db>.lock` onto it).
 *  3. First writer runs online `store.gc({ ..., vacuum: "full" })` while a
 *     later second writer is live → detected via the later writer's lease file
 *     and refused until the later writer exits.
 *  4. Live instance registry fallback (`<state>/instances/*.json`): a pre-fix
 *     or lock-less live proxy whose `sessionsDir` matches `dir` still blocks
 *     full gc, whereas a live proxy on a DIFFERENT `sessionsDir` does not.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stateDir } from "../src/paths.js";
import { runStorageGcCommand } from "../src/storage-maintenance.js";
import { UnifiedStore } from "../src/storage/store.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

const CHILD_HOLDER = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const { UnifiedStore } = await import("./src/storage/store.ts");
const dir = process.env.BILI_T8268_DIR;
const tag = process.env.BILI_T8268_TAG;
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

function alive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
    }
}

function spawnHolder(dir: string, tag: string): ChildProcess {
    return spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", CHILD_HOLDER], {
        cwd: ROOT,
        env: { ...process.env, BILI_T8268_DIR: dir, BILI_T8268_TAG: tag },
        stdio: ["ignore", "ignore", "ignore"],
    });
}

async function waitFor(cond: () => boolean, ms: number, what: string): Promise<void> {
    const deadline = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 40));
    }
}

function exitOf(ch: ChildProcess): Promise<number> {
    return new Promise((resolve, reject) => {
        if (ch.exitCode !== null) return resolve(ch.exitCode);
        const timer = setTimeout(() => reject(new Error("child did not exit in time")), 40_000);
        ch.on("exit", (code) => {
            clearTimeout(timer);
            resolve(code ?? -1);
        });
        ch.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

function lockPid(file: string): number {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown };
    assert.equal(typeof parsed.pid, "number", `lockfile ${file} carries a numeric pid`);
    return parsed.pid as number;
}

function lockFilesIn(dir: string): string[] {
    return readdirSync(dir).filter((name) => name.startsWith("index.db") && name.endsWith(".lock"));
}

test("#8268: storage gc --vacuum full refuses after first writer exits cleanly while second writer stays live", { timeout: 60_000 }, async (t) => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_STORAGE_UNIFIED = "full";
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8268-handoff-"));
    const children: ChildProcess[] = [];
    t.after(() => {
        process.env.BILI_STORAGE_UNIFIED = prevUnified;
        for (const ch of children) {
            try { ch.kill("SIGKILL"); } catch { /* gone */ }
        }
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best-effort */ }
    });

    const ch1 = spawnHolder(dir, "1");
    children.push(ch1);
    await waitFor(() => existsSync(path.join(dir, "ready-1")), 40_000, "first writer ready");
    const pid1 = Number(readFileSync(path.join(dir, "ready-1"), "utf8"));

    const ch2 = spawnHolder(dir, "2");
    children.push(ch2);
    await waitFor(() => existsSync(path.join(dir, "ready-2")), 40_000, "second writer ready");
    const pid2 = Number(readFileSync(path.join(dir, "ready-2"), "utf8"));

    assert.equal(lockPid(path.join(dir, "index.db.lock")), pid1, "primary lock records first writer while both live");

    // First writer exits cleanly — lockfile must hand off to pid2, never vanish.
    writeFileSync(path.join(dir, "close-1"), "1");
    assert.equal(await exitOf(ch1), 0);
    assert.ok(existsSync(path.join(dir, "index.db.lock")), "primary lock stays present for surviving second writer");
    assert.equal(lockPid(path.join(dir, "index.db.lock")), pid2, "primary lock handed off to surviving second writer");

    const refused = await runStorageGcCommand({ dir, vacuum: "full" });
    assert.equal(refused.code, 1, "full gc refuses while second writer survives");
    assert.match(refused.text, new RegExp(`pid ${pid2}`));

    const jsonRefused = await runStorageGcCommand({ dir, vacuum: "full", json: true });
    assert.equal(jsonRefused.code, 1);
    const parsed = JSON.parse(jsonRefused.text) as { refused?: unknown; writerPid?: unknown };
    assert.equal(parsed.refused, true);
    assert.equal(parsed.writerPid, pid2);

    const inc = await runStorageGcCommand({ dir, vacuum: "incremental" });
    assert.equal(inc.code, 0, "incremental gc stays allowed while second writer is live");

    writeFileSync(path.join(dir, "close-2"), "1");
    assert.equal(await exitOf(ch2), 0);
    assert.deepEqual(lockFilesIn(dir), [], "all lock/lease files cleaned up once every writer exits");

    const ok = await runStorageGcCommand({ dir, vacuum: "full" });
    assert.equal(ok.code, 0, "full gc proceeds once last writer exits");
});

test("#8268: storage gc --vacuum full refuses after first writer is SIGKILLed while second writer stays live", { timeout: 60_000 }, async (t) => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_STORAGE_UNIFIED = "full";
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8268-sigkill-"));
    const children: ChildProcess[] = [];
    t.after(() => {
        process.env.BILI_STORAGE_UNIFIED = prevUnified;
        for (const ch of children) {
            try { ch.kill("SIGKILL"); } catch { /* gone */ }
        }
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best-effort */ }
    });

    const ch1 = spawnHolder(dir, "1");
    children.push(ch1);
    await waitFor(() => existsSync(path.join(dir, "ready-1")), 40_000, "first writer ready");
    const pid1 = Number(readFileSync(path.join(dir, "ready-1"), "utf8"));

    const ch2 = spawnHolder(dir, "2");
    children.push(ch2);
    await waitFor(() => existsSync(path.join(dir, "ready-2")), 40_000, "second writer ready");
    const pid2 = Number(readFileSync(path.join(dir, "ready-2"), "utf8"));

    // Crash the first writer so index.db.lock is left pointing at dead pid1.
    ch1.kill("SIGKILL");
    await exitOf(ch1);
    await waitFor(() => !alive(pid1), 10_000, "crashed first writer pid to die");
    assert.equal(lockPid(path.join(dir, "index.db.lock")), pid1, "stale primary lock still holds crashed pid1");

    const refused = await runStorageGcCommand({ dir, vacuum: "full", json: true });
    assert.equal(refused.code, 1, "full gc still refuses via surviving second writer's lease");
    const parsed = JSON.parse(refused.text) as { refused?: unknown; writerPid?: unknown };
    assert.equal(parsed.refused, true);
    assert.equal(parsed.writerPid, pid2);
    assert.equal(lockPid(path.join(dir, "index.db.lock")), pid2, "open healed primary lock onto surviving writer");

    writeFileSync(path.join(dir, "close-2"), "1");
    assert.equal(await exitOf(ch2), 0);

    const ok = await runStorageGcCommand({ dir, vacuum: "full" });
    assert.equal(ok.code, 0, "full gc succeeds after survivor exits");
    assert.deepEqual(lockFilesIn(dir), [], "stale and closed leases are cleaned up");
});

test("#8268: first writer's own online store.gc(full) detects a later second writer via lease file", { timeout: 60_000 }, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8268-later-"));
    const dbPath = path.join(dir, "index.db");
    const store = UnifiedStore.open(dbPath);
    const children: ChildProcess[] = [];
    t.after(() => {
        for (const ch of children) {
            try { ch.kill("SIGKILL"); } catch { /* gone */ }
        }
        try { store.close(); } catch { /* gone */ }
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best-effort */ }
    });

    assert.equal(store.lockHolder(), null, "opened first with no foreign holder");
    assert.equal(store.activeForeignWriter(), null);

    const ch2 = spawnHolder(dir, "2");
    children.push(ch2);
    await waitFor(() => existsSync(path.join(dir, "ready-2")), 40_000, "later writer ready");
    const pid2 = Number(readFileSync(path.join(dir, "ready-2"), "utf8"));

    assert.equal(store.activeForeignWriter(), pid2, "first writer sees later writer via per-handle lease");
    assert.throws(
        () => store.gc({ archiveAfterDays: 0, archiveDir: path.join(dir, "archive"), vacuum: "full" }),
        (err: Error) => err.message.includes(`pid ${pid2}`) && err.message.includes("[#4612]"),
        "online full gc refuses while later writer is live",
    );

    writeFileSync(path.join(dir, "close-2"), "1");
    assert.equal(await exitOf(ch2), 0);

    assert.equal(store.activeForeignWriter(), null, "refusal lifts once later writer exits");
    store.gc({ archiveAfterDays: 0, archiveDir: path.join(dir, "archive"), vacuum: "full" });
});

test("#8268: live instance registry fallback blocks full gc only for matching sessionsDir", { timeout: 60_000 }, async (t) => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_STORAGE_UNIFIED = "full";
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8268-reg-target-"));
    const otherDir = mkdtempSync(path.join(os.tmpdir(), "bili-8268-reg-other-"));
    const instancesDir = path.join(stateDir(), "instances");
    mkdirSync(instancesDir, { recursive: true });
    const markerFile = path.join(instancesDir, "test-8268-peer.json");
    const dummy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    t.after(() => {
        process.env.BILI_STORAGE_UNIFIED = prevUnified;
        try { rmSync(markerFile, { force: true }); } catch { /* gone */ }
        try { dummy.kill("SIGKILL"); } catch { /* gone */ }
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best-effort */ }
        try { rmSync(otherDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best-effort */ }
    });

    await waitFor(() => dummy.pid !== undefined && alive(dummy.pid), 10_000, "dummy proxy alive");
    // Seed an index.db cleanly so there are zero .lock files in dir.
    const seed = UnifiedStore.open(path.join(dir, "index.db"));
    seed.close();
    assert.deepEqual(lockFilesIn(dir), [], "no lockfiles present before registry check");

    // Negative control: live registry entry for a DIFFERENT sessionsDir must not block dir.
    writeFileSync(markerFile, JSON.stringify({
        instanceId: "test-8268-peer",
        pid: dummy.pid,
        port: 19999,
        origin: "http://127.0.0.1:19999",
        startedAt: Date.now(),
        sessionsDir: otherDir,
    }));
    const allowed = await runStorageGcCommand({ dir, vacuum: "full" });
    assert.equal(allowed.code, 0, "live peer on a different sessionsDir does not block full gc");

    // Positive control: live registry entry pointing at dir blocks full gc even with no lockfile.
    writeFileSync(markerFile, JSON.stringify({
        instanceId: "test-8268-peer",
        pid: dummy.pid,
        port: 19999,
        origin: "http://127.0.0.1:19999",
        startedAt: Date.now(),
        sessionsDir: dir,
    }));
    const refused = await runStorageGcCommand({ dir, vacuum: "full", json: true });
    assert.equal(refused.code, 1, "live peer in instance registry blocks full gc on matching sessionsDir");
    const parsed = JSON.parse(refused.text) as { refused?: unknown; writerPid?: unknown };
    assert.equal(parsed.refused, true);
    assert.equal(parsed.writerPid, dummy.pid);
});
