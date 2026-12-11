import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openWorkerBackedStore } from "../src/storage/sqlite-worker-client.js";
import { UnifiedShadow } from "../src/storage/shadow.js";
import type { LegacySessionLike } from "../src/storage/ingest.js";

function open(options: { testIngestDelayMs?: number } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-sqlite-worker-"));
    const opened = openWorkerBackedStore(path.join(dir, "index.db"), undefined, options);
    return { dir, ...opened };
}

async function close(h: ReturnType<typeof open>): Promise<void> {
    await h.client.close();
    h.reader.closeReadOnly();
    rmSync(h.dir, { recursive: true, force: true });
}

test("an awaited worker write keeps an otherwise idle process alive until settlement", () => {
    const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const source = `
        import { mkdtempSync, rmSync } from "node:fs";
        import { tmpdir } from "node:os";
        import path from "node:path";
        import { openWorkerBackedStore } from "./src/storage/sqlite-worker-client.ts";
        const dir = mkdtempSync(path.join(tmpdir(), "bili-sqlite-worker-liveness-"));
        const h = openWorkerBackedStore(path.join(dir, "index.db"));
        await h.client.call("setKv", ["worker", "liveness", "ok"]);
        if (h.store.getKv("worker", "liveness") !== "ok") throw new Error("worker write did not settle");
        await h.client.close();
        h.reader.closeReadOnly();
        rmSync(dir, { recursive: true, force: true });
    `;
    const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", source], { cwd, encoding: "utf8", timeout: 20_000 });
    assert.equal(run.status, 0, run.stderr || run.stdout);
});

test("SQLite writes run without blocking the host event loop", async () => {
    const h = open({ testIngestDelayMs: 300 });
    try {
        const started = Date.now();
        const write = h.client.call("ingestSession", [{
            session: {
                sessionId: "worker-event-loop", createdAt: 1, updatedAt: 1, nextBlockId: 1, nextRunId: 1,
                metaJson: "{}", statsJson: "{}", metadataJson: "{}", kstateJson: "{}",
                tailJson: "{\"tailSeqs\":[],\"tailFolded\":false}", ccrJson: null,
            },
            messages: [], blocks: [], deadRefs: [], refs: [], ccrEntries: [],
        }]);
        let timerFired = false;
        const timer = delay(100).then(() => { timerFired = true; });
        await timer;
        assert.equal(timerFired, true);
        assert.ok(Date.now() - started < 250, "the worker's synchronous SQLite delay must not block the host");
        assert.equal(await write, true);
    } finally {
        await close(h);
    }
});

test("UnifiedShadow record building, planning and ingest run off the host event loop", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-sqlite-worker-shadow-"));
    const shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "sqlite" }, (record) => record as LegacySessionLike, undefined, undefined, undefined, undefined, { testIngestDelayMs: 150 });
    assert.ok(shadow);
    t.after(async () => {
        await shadow.closeAsync();
        rmSync(dir, { recursive: true, force: true });
    });
    const record: LegacySessionLike = {
        id: "worker-shadow", createdAt: 1, lastSeen: 2,
        meta: { protocol: "openai" }, stats: { requests: 1 }, metadata: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, nextBlockId: 1, nextRunId: 1 },
        blockContents: new Map(), lastMessages: [], lastMessagesFolded: false,
    };
    const started = Date.now();
    const save = shadow.recordAsync(record);
    await delay(100);
    assert.ok(Date.now() - started < 140, "record conversion and planning must not block the host");
    await save;
    assert.equal(shadow.stats.ingests, 1);
    assert.equal(shadow.ingestFailures, 0);
    assert.equal(shadow.viewFor("worker-shadow")?.id, "worker-shadow");
});

test("synchronous close drains an already scheduled shadow record", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-sqlite-worker-sync-close-"));
    const shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "sqlite" }, (record) => record as LegacySessionLike);
    assert.ok(shadow);
    let closed = false;
    t.after(async () => {
        if (!closed) await shadow.closeAsync();
        rmSync(dir, { recursive: true, force: true });
    });
    const record: LegacySessionLike = {
        id: "worker-sync-close", createdAt: 1, lastSeen: 2,
        meta: { protocol: "openai" }, stats: { requests: 1 }, metadata: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, nextBlockId: 1, nextRunId: 1 },
        blockContents: new Map(), lastMessages: [], lastMessagesFolded: false,
    };
    const save = shadow.recordAsync(record);
    shadow.close();
    closed = true;
    await save;
    assert.equal(shadow.stats.ingests, 1);
    assert.equal(shadow.ingestFailures, 0);
});

test("egress recovery, diff and append run in the worker", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-sqlite-worker-egress-"));
    const shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "sqlite" }, (record) => record as LegacySessionLike, undefined, undefined, undefined, undefined, { testIngestDelayMs: 150 });
    assert.ok(shadow);
    t.after(async () => {
        await shadow.closeAsync();
        rmSync(dir, { recursive: true, force: true });
    });
    const started = Date.now();
    const first = shadow.recordEgressTurnAsync({
        sessionId: "worker-egress", prev: undefined, systemText: "sys", nowMs: 1,
        conversation: [{ id: "egress-1", role: "user", contentType: "text", text: "hello" }],
    });
    await delay(100);
    assert.ok(Date.now() - started < 140, "egress recording must not block the host");
    const view = await first;
    assert.equal(shadow.egressOpLogSync()?.egressStateMaxSeq("worker-egress"), 2);
    const next = await shadow.recordEgressTurnAsync({
        sessionId: "worker-egress", prev: view, systemText: "sys", nowMs: 2,
        conversation: [
            { id: "egress-1", role: "user", contentType: "text", text: "hello" },
            { id: "egress-2", role: "assistant", contentType: "text", text: "world" },
        ],
    });
    assert.deepEqual(next.map((row) => row.msgid), ["egress-system", "egress-1", "egress-2"]);
});

test("worker reads form a write barrier and preserve committed refs", async () => {
    const h = open();
    try {
        const input = {
            session: {
                sessionId: "worker-refs", createdAt: 1, updatedAt: 1, nextBlockId: 1, nextRunId: 1,
                metaJson: "{}", statsJson: "{}", metadataJson: "{}", kstateJson: "{}",
                tailJson: "{\"tailSeqs\":[],\"tailFolded\":false}", ccrJson: null,
            },
            messages: [], blocks: [], deadRefs: [], ccrEntries: [],
            refs: [{ ref: "m00001", refNum: 1, rawId: "raw-1", ord: 0 }],
        };
        assert.equal(await h.client.call("ingestSession", [input]), true);
        assert.deepEqual(h.store.getRefs("worker-refs").map((r) => r.ref), ["m00001"]);
    } finally {
        await close(h);
    }
});

