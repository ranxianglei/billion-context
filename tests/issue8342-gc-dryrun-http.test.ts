// #8342: POST /__bili/storage/gc must honour the body's dryRun flag. Before the
// fix the handler parsed only {archiveAfterDays, vacuum} and ran the real
// destructive sweep even for {"dryRun":true}; the CLI lane (--dry-run) already
// returned a read-only plan via unifiedGcPlan (#3928). These tests pin the HTTP
// parity, both directions each (#3617):
//   D1 dryRun:true returns the sweep plan and mutates NOTHING (no archive log).
//   D2 a real run (no dryRun) archives the past-retention session, writes the
//      archive log, and the response says dryRun:false so the mode is loud.
//   D3 a non-boolean dryRun (e.g. the string "true") is rejected 400, never
//      silently treated as falsy and executed.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { startServer } from "../src/server.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { _resetStoreForTest } from "../src/persist.ts";
import { makeOpts } from "./corrupt-index-child.ts";
import { rmrf } from "./tmp-rm.ts";

process.env.BILI_PERSIST_ZSTD = "0";

interface CoreMsg { id: string; role: string; contentType: string; text: string }
const mkMsg = (id: string, text: string): CoreMsg => ({ id, role: "user", contentType: "text", text });

const mkSession = (id: string, msgs: CoreMsg[], lastSeen: number): LegacySessionLike => ({
    id,
    createdAt: 1_000,
    lastSeen,
    meta: { protocol: "openai" },
    stats: {},
    metadata: { label: `label-${id}` },
    state: { blocks: [], nextBlockId: 1, nextRunId: 1, messageRefs: { byRaw: {}, byRef: {} } },
    blockContents: new Map(),
    lastMessages: msgs as unknown as LegacySessionLike["lastMessages"],
    lastMessagesFolded: false,
    pluginSnapshot: undefined,
    contentStore: undefined,
} as unknown as LegacySessionLike);

function close(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

async function freePort(): Promise<number> {
    const server = http.createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    await close(server);
    return port;
}

async function postJson(port: number, p: string, body: unknown): Promise<{ status: number; doc: Record<string, unknown> }> {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, doc: (await res.json()) as Record<string, unknown> };
}

interface Harness {
    port: number;
    base: string;
    archiveLog: string;
    proxy: http.Server;
}

/** Isolated sessions dir + a seeded index.db (one 400-day-old and one 1-day-old
 *  session) + a live proxy. Seeding happens through a separate UnifiedStore that
 *  is closed before the server opens the same file, so there is no lock overlap. */
async function setup(): Promise<Harness> {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "bili-8342-"));
    const sessionsDir = path.join(base, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    process.env.BILI_SESSIONS_DIR = sessionsDir;
    process.env.BILI_CONFIG_FILE = path.join(base, "absent-config.json");
    process.env.XDG_CACHE_HOME = path.join(base, "cache");
    process.env.XDG_STATE_HOME = path.join(base, "state");
    process.env.BILI_STORAGE_UNIFIED = "full";
    _resetStoreForTest();

    const now = Date.now();
    const DAY = 86_400_000;
    const seed = UnifiedStore.open(path.join(sessionsDir, "index.db"));
    try {
        seed.ingestSession(planIngest(mkSession("sess-old", [mkMsg("m-old", "ancient body ".repeat(50))], now - 400 * DAY)));
        seed.ingestSession(planIngest(mkSession("sess-new", [mkMsg("m-new", "fresh body ".repeat(50))], now - 1 * DAY)));
    } finally {
        seed.close();
    }

    const upstreamPort = await freePort();
    const proxy = await startServer(makeOpts(upstreamPort));
    await once(proxy, "listening");
    const port = (proxy.address() as { port: number }).port;
    return { port, base, archiveLog: path.join(sessionsDir, "archive", UnifiedStore.ARCHIVE_LOG_NAME), proxy };
}

async function teardown(h: Harness): Promise<void> {
    await close(h.proxy);
    _resetStoreForTest();
    rmrf(h.base);
}

test("#8342 D1: dryRun:true returns the sweep plan and mutates nothing", async () => {
    const h = await setup();
    try {
        const { status, doc } = await postJson(h.port, "/__bili/storage/gc?vacuum=incremental", { dryRun: true, archiveAfterDays: 365 });
        assert.equal(status, 200);
        assert.equal(doc.ok, true);
        assert.equal(doc.dryRun, true, "response declares it was a dry run");
        assert.equal(doc.archiveAfterDays, 365);
        const plan = doc.plan as { cutoff: number | null; candidates: { sessionId: string }[] } | undefined;
        assert.ok(plan, "dry run returns the sweep plan");
        assert.ok(plan.candidates.some((c) => c.sessionId === "sess-old"), "the past-retention session is a candidate");
        assert.ok(!plan.candidates.some((c) => c.sessionId === "sess-new"), "the fresh session is not a candidate");
        assert.equal(fs.existsSync(h.archiveLog), false, "dry run writes no archive log — nothing mutated");
    } finally {
        await teardown(h);
    }
});

test("#8342 D2: a real run archives the past-retention session and says dryRun:false", async () => {
    const h = await setup();
    try {
        const { status, doc } = await postJson(h.port, "/__bili/storage/gc", { archiveAfterDays: 365 });
        assert.equal(status, 200);
        assert.equal(doc.ok, true);
        assert.equal(doc.dryRun, false, "response declares it was a real run");
        assert.equal(doc.archived, 1, "the 400-day-old session archives");
        assert.equal(fs.existsSync(h.archiveLog), true, "the real run writes the archive log");
    } finally {
        await teardown(h);
    }
});

test("#8342 D3: a non-boolean dryRun is rejected, not silently executed", async () => {
    const h = await setup();
    try {
        const { status, doc } = await postJson(h.port, "/__bili/storage/gc", { dryRun: "true", archiveAfterDays: 365 });
        assert.equal(status, 400, "string dryRun is rejected, not treated as falsy");
        assert.equal(doc.ok, false);
        assert.equal(fs.existsSync(h.archiveLog), false, "the rejected request mutated nothing");
    } finally {
        await teardown(h);
    }
});