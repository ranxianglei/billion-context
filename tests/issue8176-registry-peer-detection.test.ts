// #8176: PR #8174 made the <db>.lock lifetime the FIRST writer's — a later
// opener no longer overwrites it — so the lockfile can never show a LATER
// writer, and activeForeignWriter() went blind in exactly the dual-instance
// scenario #5082 supports: instance A (first writer) self-full-VACUUMs while
// instance B (later, same sessions dir) writes. Option B (owner ruling): the
// #394 cross-instance registry becomes a THIRD evidence source, independent
// of the lockfile, which makes peer detection bidirectional. Gate discipline
// (#3617): every direction asserted — triggers when it should (a live
// registered peer sharing this store's sessions dir), does NOT trigger when
// it should not (different dir, dead pid, no sessionsDir, stale same-pid
// marker, malformed marker, missing registry, own marker).
import assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

// Pin the env BEFORE any store/registry access: shared topology requires the
// db to be <BILI_SESSIONS_DIR>/index.db, and the registry lives under
// <XDG_STATE_HOME>/billion-context/instances (both resolve lazily at call
// time, so the ambient user state dir is never read).
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_CONFIG_FILE = path.join(mkdtempSync(path.join(os.tmpdir(), "bili-8176-cfg-")), "no-config.json");
process.env.BILI_SESSIONS_DIR = mkdtempSync(path.join(os.tmpdir(), "bili-8176-sess-"));
process.env.XDG_STATE_HOME = mkdtempSync(path.join(os.tmpdir(), "bili-8176-xdgstate-"));

const { UnifiedStore } = await import("../src/storage/store.js");
const { registerInstanceAndWarn, getOwnInstanceId } = await import("../src/instance.js");

const SESSIONS_DIR = process.env.BILI_SESSIONS_DIR as string;

function registryDir(): string {
    return path.join(process.env.XDG_STATE_HOME as string, "billion-context", "instances");
}

function markerFile(id: string): string {
    return path.join(registryDir(), `${id}.json`);
}

/** Write a raw registry marker. The pid is the test process's own — the
 *  sanctioned in-process double for "a second instance whose process is
 *  alive": liveness is judged by pid, identity by instanceId + sessionsDir. */
function writeMarker(id: string, fields: Record<string, unknown>): void {
    mkdirSync(registryDir(), { recursive: true });
    writeFileSync(markerFile(id), JSON.stringify({ instanceId: id, port: 0, origin: "http://127.0.0.1:0", ...fields }));
}

function rmMarker(id: string): void {
    try {
        rmSync(markerFile(id), { force: true });
    } catch {
        /* already gone */
    }
}

const store = UnifiedStore.open(path.join(SESSIONS_DIR, "index.db"));
const lockPid = (): number => (JSON.parse(readFileSync(path.join(SESSIONS_DIR, "index.db.lock"), "utf8")) as { pid?: unknown }).pid as number;

test("#8176: no registry directory — fail-open null, no throw", () => {
    rmSync(registryDir(), { recursive: true, force: true });
    assert.ok(!existsSync(registryDir()), "precondition: the registry directory does not exist");
    assert.equal(store.activeForeignWriter(), null, "missing registry is no evidence");
});

test("#8176: a malformed marker — fail-open null, no throw", () => {
    mkdirSync(registryDir(), { recursive: true });
    writeFileSync(markerFile("t8176-garbage"), "this is not json {");
    assert.equal(store.activeForeignWriter(), null, "an unreadable marker contributes no evidence");
    rmMarker("t8176-garbage");
});

test("#8176: a dead pid in the registry is not a peer", () => {
    writeMarker("t8176-dead", { pid: 999999999, startedAt: Date.now(), sessionsDir: SESSIONS_DIR });
    try {
        assert.equal(store.activeForeignWriter(), null, "999999999 is dead on every supported platform");
    } finally {
        rmMarker("t8176-dead");
    }
});

test("#8176: a marker without sessionsDir (pre-#5046 build) is not counted", () => {
    // Legacy builds carry no sessionsDir AND re-stamp the lockfile
    // unconditionally, so the lockfile sources still catch them — the
    // registry source must stay fail-open for their markers.
    writeMarker("t8176-nosessdir", { pid: process.pid, startedAt: Date.now() });
    try {
        assert.equal(store.activeForeignWriter(), null, "absent sessionsDir is no evidence");
    } finally {
        rmMarker("t8176-nosessdir");
    }
});

test("#8176: a marker for a DIFFERENT sessions dir is not a peer", () => {
    const otherDir = mkdtempSync(path.join(os.tmpdir(), "bili-8176-other-"));
    try {
        writeMarker("t8176-otherdir", { pid: process.pid, startedAt: Date.now(), sessionsDir: otherDir });
        assert.equal(store.activeForeignWriter(), null, "a peer serving another sessions dir shares no state");
    } finally {
        rmMarker("t8176-otherdir");
        rmSync(otherDir, { recursive: true, force: true });
    }
});

test("#8176: a same-pid marker predating this process's boot is not a peer (#3923 generation rule)", () => {
    writeMarker("t8176-stalegen", { pid: process.pid, startedAt: 1, sessionsDir: SESSIONS_DIR });
    try {
        assert.equal(store.activeForeignWriter(), null, "container PID reuse: a marker from before our boot belongs to a dead predecessor");
    } finally {
        rmMarker("t8176-stalegen");
    }
});

test("#8176: THE GAP — a first writer sees a later registered peer in the same sessions dir", () => {
    // The lockfile records OUR pid (we stamped it as first writer) — source
    // (2) proves nothing. Only the registry proves the peer.
    assert.equal(lockPid(), process.pid, "precondition: we are the first writer; the lockfile records our own pid");
    writeMarker("t8176-peer", { pid: process.pid, startedAt: Date.now(), sessionsDir: SESSIONS_DIR });
    try {
        assert.equal(store.activeForeignWriter(), process.pid, "the registry closes the #8174 first-writer blind spot");
    } finally {
        rmMarker("t8176-peer");
    }
});

test("#8176: the #4612 full-VACUUM refusal now fires on registry evidence, and lifts when the peer leaves", () => {
    const archiveDir = mkdtempSync(path.join(os.tmpdir(), "bili-8176-arch-"));
    writeMarker("t8176-peer-gc", { pid: process.pid, startedAt: Date.now(), sessionsDir: SESSIONS_DIR });
    try {
        assert.throws(
            () => store.gc({ archiveAfterDays: 0, archiveDir, vacuum: "full" }),
            (err: unknown) => err instanceof Error && /refused: another process \(pid \d+\)/.test(err.message),
            "full VACUUM refuses while a live registered peer writes the same dir",
        );
    } finally {
        rmMarker("t8176-peer-gc");
    }
    const result = store.gc({ archiveAfterDays: 0, archiveDir, vacuum: "full" });
    assert.ok(typeof result.archived === "number", "with the peer gone, the full VACUUM proceeds");
    rmSync(archiveDir, { recursive: true, force: true });
});

test("#8176: self-exclusion — this process's own marker is not a peer; a second marker is", () => {
    registerInstanceAndWarn(
        { instanceId: "t8176-self", pid: process.pid, port: 0, origin: "http://127.0.0.1:0", startedAt: Date.now(), sessionsDir: SESSIONS_DIR },
        () => {
            /* warned peers are irrelevant here */
        },
    );
    assert.equal(getOwnInstanceId(), "t8176-self", "registration set the process's own identity");
    assert.equal(store.activeForeignWriter(), null, "only our own marker present → no peer");
    writeMarker("t8176-peer2", { pid: process.pid, startedAt: Date.now(), sessionsDir: SESSIONS_DIR });
    try {
        assert.equal(store.activeForeignWriter(), process.pid, "a SECOND registered instance with a different identity still counts");
    } finally {
        rmMarker("t8176-peer2");
        rmMarker("t8176-self");
    }
});
