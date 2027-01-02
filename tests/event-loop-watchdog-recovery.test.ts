import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import type { Worker } from "node:worker_threads";
import { armEventLoopWatchdog } from "../src/event-loop-watchdog.ts";
import { _resetStoreForTest, SessionStore } from "../src/persist.ts";
import { _resetSessionsForTest, initSessions } from "../src/session.ts";
import { UnifiedShadow } from "../src/storage/shadow.ts";
import { rmrf } from "./tmp-rm.ts";

const MiB = 1024 * 1024;
const region = 32 * 1024;
const db = path.join("fixture", "index.db");

// Drive the actual inline worker and its parent handle with a virtual clock.
// The worker sees only simulated file metadata, never a real pid or database.
function watchdog(t: TestContext, walBytes = 64 * MiB, initialShm = 0) {
    let now = 0;
    let shmBytes: number | undefined = initialShm;
    let tick: () => void;
    const trips: number[] = [];
    const lines: string[] = [];
    const reads: string[] = [];
    const fs = {
        statSync(file: string, options?: { throwIfNoEntry: boolean }) {
            reads.push(file);
            if (file.endsWith("-wal")) return { size: walBytes };
            if (shmBytes === undefined) throw new Error("unreadable");
            if (shmBytes === 0 && options?.throwIfNoEntry === false) return undefined;
            return { size: shmBytes };
        },
        appendFileSync(_file: string, line: string) { lines.push(line); },
    };
    const handle = armEventLoopWatchdog({
        logFile: "fixture.log",
        stderrTty: false,
        fatalMode: "report",
        onTrip: gap => trips.push(gap),
        spawnWorker(code) {
            const worker = new EventEmitter();
            const parentPort = Object.assign(new EventEmitter(), {
                postMessage: (message: unknown) => worker.emit("message", message),
            });
            runInNewContext(code, {
                Date: class extends Date { static now() { return now; } },
                setInterval(fn: () => void) { tick = fn; return 1; },
                require(name: string) {
                    if (name === "fs") return fs;
                    if (name === "worker_threads") return { parentPort };
                    throw new Error("unexpected module " + name);
                },
            });
            return Object.assign(worker, {
                postMessage: (message: unknown) => parentPort.emit("message", message),
                terminate: async () => 0,
            }) as unknown as Worker;
        },
    });
    assert.ok(handle);
    t.after(() => handle.stop());
    return {
        trips, lines, reads, watchSqliteOpen: handle.watchSqliteOpen,
        at(seconds: number, regions: number | undefined) {
            now = seconds * 1000;
            shmBytes = regions === undefined ? undefined : regions * region;
            tick();
        },
    };
}

test("startup: a growing WAL index survives five minutes, then a failed SQLite open ends the allowance", async t => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-wal-open-"));
    process.env.BILI_SESSIONS_DIR = dir;
    process.env.BILI_STORAGE_BACKEND = "sqlite";
    process.env.BILI_PERSIST = "1";
    t.after(() => {
        _resetSessionsForTest();
        _resetStoreForTest();
        rmrf(dir);
    });
    const h = watchdog(t);
    const failure = new Error("simulated open failure");
    t.mock.method(UnifiedShadow, "maybeOpen", () => {
        h.at(30, 1);
        h.at(260, 2);
        h.at(300, 3);
        h.at(550, 4);
        throw failure;
    });
    await assert.rejects(initSessions(h.watchSqliteOpen), failure);
    assert.deepEqual(h.trips, []);
    const index = path.join(dir, "index.db");
    assert.deepEqual([...new Set(h.reads)], [index + "-wal", index + "-shm"]);
    assert.equal(h.lines.filter(line => line.includes("WAL recovery")).length, 1);
    assert.ok(h.lines.every(line => !line.includes(index)));
    h.at(850, 5);
    assert.deepEqual(h.trips, [300_000]);
});

test("successful open restores the ordinary deadline even if a peer keeps growing the index", t => {
    const h = watchdog(t);
    process.env.BILI_STORAGE_BACKEND = "sqlite";
    t.mock.method(UnifiedShadow, "maybeOpen", () => {
        h.at(120, 2);
        return null;
    });
    const store = new SessionStore({ dir: path.dirname(db), enabled: true, watchSqliteOpen: h.watchSqliteOpen });
    t.after(() => store.closeQuietly());
    const reads = h.reads.length;
    assert.ok(reads > 0);
    h.at(419, 3);
    assert.deepEqual(h.trips, []);
    h.at(420, 4);
    assert.deepEqual(h.trips, [300_000]);
    assert.equal(h.reads.length, reads);
});

test("disabled persistence and network storage never consult local WAL files", async t => {
    const h = watchdog(t);
    const opts = { dir: path.dirname(db), watchSqliteOpen: h.watchSqliteOpen };
    process.env.BILI_STORAGE_BACKEND = "sqlite";
    new SessionStore({ ...opts, enabled: false }).closeQuietly();
    process.env.BILI_STORAGE_BACKEND = "mysql";
    const open = t.mock.method(UnifiedShadow, "openAsync", async () => null);
    await new SessionStore({ ...opts, enabled: true }).closeQuietlyAsync();
    assert.equal(open.mock.callCount(), 1);
    assert.deepEqual(h.reads, []);
});

test("a small WAL, stale large index or lost metadata grants no extra time", t => {
    for (const [h, first, last] of [
        [watchdog(t, 64 * MiB - 1), 2, 3],
        [watchdog(t, 512 * MiB, 8 * MiB), 256, 256],
        [watchdog(t), 2, undefined],
    ] as const) {
        h.watchSqliteOpen(db);
        h.at(200, first);
        h.at(300, last);
        assert.deepEqual(h.trips, [300_000]);
    }
});

test("a stale index can truncate once, but re-growing the same regions cannot hide a stall", t => {
    const h = watchdog(t, 512 * MiB, 8 * MiB);
    h.watchSqliteOpen(db);
    h.at(60, 1);
    h.at(200, 2);
    h.at(300, 2);
    h.at(350, 1);
    h.at(499, 2);
    assert.deepEqual(h.trips, []);
    h.at(500, 2);
    h.at(505, 2);
    assert.deepEqual(h.trips, [500_000]);
});

test("continuous growth still trips at the two-hour startup limit", t => {
    const h = watchdog(t, 1536 * MiB);
    h.watchSqliteOpen(db);
    for (let minute = 1; minute < 120; minute++) h.at(minute * 60, minute);
    assert.deepEqual(h.trips, []);
    h.at(7200, 120);
    assert.deepEqual(h.trips, [7_200_000]);
});
