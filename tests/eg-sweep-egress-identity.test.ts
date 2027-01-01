/**
 * eg 系列扫尾 (proposal discussions/7735, KDD #25) — the four fixes land as
 * ONE sweep:
 *   1. egress-mode table creation gate: a fresh eg-mode database gets EXACTLY
 *      the core trio (sessions/session_ext/kv_store) plus the four egress
 *      tables — none of the 12 legacy tables; a later open with the gate off
 *      converges them back in (probe-first, nothing ever dropped);
 *   2. the minimal identity row: the first armed request lands a sessions
 *      row (first row already carries metadata.egressAuthority=true) BEFORE
 *      the egress append and before any flush — idempotent per-turn upsert,
 *      first-parent-wins lineage, self-healing;
 *   3. the arm turn's dead l1_world row is cleaned in the same transaction
 *      (armed rows and R3 breaker latch rows survive);
 *   4. kv hygiene: the 256-char value cap (frozen whitelist for the two
 *      known growing keys) plus the eg-mode retirement of the three big
 *      blobs (session-order / plugin-conversations / prefix-affinity for
 *      identified clients).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { UnifiedStore, KV_VALUE_MAX_CHARS, KV_VALUE_WHITELIST } from "../src/storage/store.ts";
import { EGRESS_IDENTITY_METADATA_KEYS, sanitizeEgressIdentityMetadata } from "../src/storage/egress-record.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { prefixAffinity } from "../src/prefix-affinity.ts";
import { _resetAffinityPersistForTest, flushPrefixAffinity, hydrateAffinityUnified, scheduleAffinityPersist } from "../src/affinity-persist.ts";
import { _resetSessionsForTest, type Session } from "../src/session.ts";
import { resolveEgressAuthority } from "../src/server/egress-lane-io.js";
import { _setForTest } from "../src/registry.ts";
import { resetToolRingForTest } from "../src/tool-ring.ts";
import { setLogCapture } from "../src/logger.ts";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";
const hermetic = mkdtempSync(join(tmpdir(), "bili-eg-sweep-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
const testRoot = mkdtempSync(join(tmpdir(), "bili-eg-sweep-"));
function rmBestEffort(p: string): void {
    try { rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* leaked temp dir is harmless */ }
}
test.after(() => rmBestEffort(testRoot));

const MODEL = "claude-test";

type Db = ReturnType<typeof openSqliteDatabase>["db"];

function tablesOf(db: Db): string[] {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
        .map((r) => r.name)
        .filter((n) => !n.startsWith("sqlite_"))
        .sort();
}

const EG_CORE_TABLES = ["egress_block_flow", "egress_block_state", "egress_flow", "egress_state", "egress_usage", "kv_store", "session_ext", "sessions"];
const LEGACY_TABLES = ["blocks", "checkpoints", "conversations", "content", "dead_refs", "l1_world", "message_media", "messages", "orphan_blocks", "refs", "state_fields"];

// ---------------------------------------------------------------------------
// A1: the table creation gate (fresh eg db = 8 tables; convergence back to 19)
// ---------------------------------------------------------------------------

test("A1: fresh egress-mode database creates exactly the 8 core+egress tables; a legacy open converges the 11 back in", () => {
    // The egress plane is DEFAULT-ON since the 2026-12-09 owner ruling, and
    // the gate-ON DDL adds the egress_debug table — pin the gate OFF here so
    // this test keeps testing the table gate itself, not the new default.
    const savedPlane = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    const dir = mkdtempSync(join(testRoot, "a1-"));
    const { db } = openSqliteDatabase(join(dir, "index.db"));
    try {
        migrateSchema(db, { legacyTables: false });
        assert.deepEqual(tablesOf(db), EG_CORE_TABLES, `fresh eg db tables (got ${tablesOf(db).join(", ")})`);
        // Convergence: the same file reopened with the gate ON (egressPlane
        // flipped off) must get the 11 legacy tables back in one probe pass.
        migrateSchema(db); // default: legacyTables = true
        const all = tablesOf(db);
        for (const t of [...EG_CORE_TABLES, ...LEGACY_TABLES]) assert.ok(all.includes(t), `converged db carries ${t}`);
        assert.equal(all.length, EG_CORE_TABLES.length + LEGACY_TABLES.length, `exactly 19 tables after convergence (got ${all.length})`);
    } finally {
        db.close();
        rmBestEffort(dir);
        if (savedPlane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedPlane;
    }
});

test("A1b: a fresh LEGACY database is unchanged (all 19 tables, as before this change)", () => {
    // Gate pinned OFF (see A1): the default-ON egress plane adds egress_debug
    // to a fresh migrate; this test pins the pre-change 19-table shape.
    const savedPlane = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    const dir = mkdtempSync(join(testRoot, "a1b-"));
    const { db } = openSqliteDatabase(join(dir, "index.db"));
    try {
        migrateSchema(db);
        assert.equal(tablesOf(db).length, 19, `legacy fresh db keeps all 19 tables (got ${tablesOf(db).join(", ")})`);
    } finally {
        db.close();
        rmBestEffort(dir);
        if (savedPlane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedPlane;
    }
});

// ---------------------------------------------------------------------------
// A2: the minimal identity row (store level)
// ---------------------------------------------------------------------------

function openLegacyStore(dir: string): UnifiedStore {
    // Open with the gate OFF so the legacy tables exist (the identity row
    // method serves both shapes; eg-mode DBs simply skip the l1 cleanup).
    const saved = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    let store: UnifiedStore;
    try {
        store = UnifiedStore.open(join(dir, "index.db"));
    } finally {
        if (saved === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = saved;
    }
    return store;
}

function identityInput(sid: string, over: Partial<Parameters<UnifiedStore["ensureEgressIdentity"]>[0]> = {}) {
    return {
        sessionId: sid,
        parentSessionId: null,
        protocol: "openai",
        label: "host-" + sid,
        title: "first title",
        hostTitle: null,
        namespace: "dsh",
        origin: "http://127.0.0.1:8199",
        createdAt: 1000,
        updatedAt: 2000,
        metaJson: JSON.stringify({ protocol: "openai" }),
        metadataJson: JSON.stringify({ egressAuthority: true, pluginAgent: "dsh" }),
        ...over,
    };
}

test("A2: the identity row lands on the FIRST call with egressAuthority already in the row; re-runs are idempotent upserts (latest-wins, one row)", () => {
    const dir = mkdtempSync(join(testRoot, "a2-"));
    const store = openLegacyStore(dir);
    const db = (store as unknown as { db: Db }).db;
    try {
        store.ensureEgressIdentity(identityInput("s1"));
        const rows = db.prepare("SELECT * FROM sessions").all() as Record<string, unknown>[];
        assert.equal(rows.length, 1, "one row");
        assert.equal(rows[0].session_id, "s1");
        assert.equal(rows[0].namespace, "dsh");
        assert.equal(rows[0].status, "active");
        assert.equal(rows[0].fork_point_seq, null, "identity never writes fork_point_seq (fork path only)");
        const metadata = JSON.parse(String(rows[0].metadata_json)) as Record<string, unknown>;
        assert.equal(metadata.egressAuthority, true, "the FIRST row already carries egressAuthority=true (the #7591 §2.1 claim, now true)");
        const meta = JSON.parse(String(rows[0].meta_json)) as Record<string, unknown>;
        assert.equal(meta.protocol, "openai", "meta_json lands (the 13th live column the 12-column list missed)");
        // payload columns stay at their DDL defaults for an egress-on row
        // (the '{}' defaults for stats/kstate/tail; NULL for the rest) —
        // never written
        const defaults: Record<string, unknown> = { stats_json: "{}", kstate_json: "{}", tail_json: "{}", orphans_json: null, last_ingested_seq: null };
        for (const col of Object.keys(defaults)) {
            assert.equal(rows[0][col], defaults[col], `payload column ${col} stays at its DDL default`);
        }
        // second turn: descriptive + metadata latest-wins, still one row
        store.ensureEgressIdentity(identityInput("s1", { title: "second title", updatedAt: 3000, metadataJson: JSON.stringify({ egressAuthority: true, lastModel: "m" }) }));
        const again = db.prepare("SELECT * FROM sessions").all() as Record<string, unknown>[];
        assert.equal(again.length, 1, "idempotent — still one row");
        assert.equal(again[0].title, "second title");
        assert.equal(again[0].updated_at, 3000);
        assert.equal(JSON.parse(String(again[0].metadata_json)).lastModel, "m");
        assert.equal(again[0].created_at, 1000, "created_at never moves");
    } finally {
        try { store.close(); } catch { /* already closed */ }
        rmBestEffort(dir);
    }
});

test("A2b: lineage survives identity upserts — a pre-inserted fork row keeps its parent + fork_point_seq; first parent wins on a bare row", () => {
    const dir = mkdtempSync(join(testRoot, "a2b-"));
    const store = openLegacyStore(dir);
    const db = (store as unknown as { db: Db }).db;
    try {
        // point-fork child shape (written by the fork path, store.ts fork):
        db.prepare("INSERT INTO sessions (session_id, parent_session_id, fork_point_seq, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
            .run("child", "parent", 7, 1000, 1000);
        store.ensureEgressIdentity(identityInput("child", { parentSessionId: "WRONG" }));
        const row = db.prepare("SELECT * FROM sessions WHERE session_id = 'child'").get() as Record<string, unknown>;
        assert.equal(row.parent_session_id, "parent", "first parent wins — the upsert must not clobber fork lineage");
        assert.equal(row.fork_point_seq, 7, "fork_point_seq untouched");
        // bare row: an identity-provided parent is adopted once, then frozen
        db.prepare("INSERT INTO sessions (session_id, created_at, updated_at) VALUES ('p', 1000, 1000)").run();
        store.ensureEgressIdentity(identityInput("p", { parentSessionId: "orig" }));
        store.ensureEgressIdentity(identityInput("p", { parentSessionId: "later" }));
        const prow = db.prepare("SELECT parent_session_id FROM sessions WHERE session_id = 'p'").get() as { parent_session_id: string | null };
        assert.equal(prow.parent_session_id, "orig", "the first non-null parent wins; later inputs do not move it");
    } finally {
        try { store.close(); } catch { /* already closed */ }
        rmBestEffort(dir);
    }
});

// ---------------------------------------------------------------------------
// A3: the arm turn's dead l1_world row — cleaned, with the R3/armed guards
// ---------------------------------------------------------------------------

test("A3: the identity transaction deletes the arm turn's dead l1 row and spares armed rows and R3 breaker latch rows", () => {
    const dir = mkdtempSync(join(testRoot, "a3-"));
    const store = openLegacyStore(dir);
    const db = (store as unknown as { db: Db }).db;
    try {
        const mk = (sid: string, opts: { witness?: string; armed?: number; r3?: number }): void => {
            db.prepare("INSERT INTO l1_world (sess_raw, ledger_id, witness_probe, issued_at, armed_at, r3_latched_at) VALUES (?, ?, ?, ?, ?, ?)")
                .run(sid, sid, opts.witness ?? "wp", 1000, opts.armed ?? null, opts.r3 ?? null);
        };
        mk("dead", {});                       // the arm-turn dead row (witness set, nothing latched)
        mk("r3", { witness: "", r3: 123 });   // R3 breaker latch row
        mk("armed", { armed: 123 });          // an armed identity row
        store.ensureEgressIdentity(identityInput("dead"));
        store.ensureEgressIdentity(identityInput("r3"));
        store.ensureEgressIdentity(identityInput("armed"));
        const rows = db.prepare("SELECT sess_raw FROM l1_world ORDER BY sess_raw").all() as { sess_raw: string }[];
        assert.deepEqual(rows.map((r) => r.sess_raw), ["armed", "r3"], `only the dead row is removed (got ${rows.map((r) => r.sess_raw).join(", ")})`);
    } finally {
        try { store.close(); } catch { /* already closed */ }
        rmBestEffort(dir);
    }
});

// ---------------------------------------------------------------------------
// A4: the kv 256-char cap + frozen whitelist
// ---------------------------------------------------------------------------

test("A4: the 256-char cap is eg-plane discipline — on with the flag, off without (legacy keeps the 4 MB budget)", () => {
    const saved = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    const capAt = (dir: string, plane: string) => {
        process.env.BILI_ROLLOUT_EGRESS_PLANE = plane;
        const store = UnifiedStore.open(join(dir, "index.db"));
        try {
            // the cap counts the STORED (JSON-stringified) value: 254 x's
            // stringify to exactly 256 chars (quotes included)
            store.setKv("notices", "ok", "x".repeat(KV_VALUE_MAX_CHARS - 2));
            assert.throws(
                () => store.setKv("notices", "big", "x".repeat(KV_VALUE_MAX_CHARS - 1)),
                (err: Error) => err.message.includes("kv value too large") && err.message.includes("notices|big"),
            );
            for (const entry of KV_VALUE_WHITELIST) {
                const [ns, key] = entry.split("|");
                store.setKv(ns, key, "y".repeat(10_000));
                assert.ok(store.getKv(ns, key) !== undefined, `${entry} is whitelisted`);
            }
        } finally {
            try { store.close(); } catch { /* already closed */ }
        }
    };
    const legacyAt = (dir: string) => {
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
        const store = UnifiedStore.open(join(dir, "index.db"));
        try {
            // no 256-char cap in legacy mode: pre-existing large values stay
            // writable (owner ruling 2026-11-26 — non-eg must not break);
            // the historical 4 MB byte budget still applies.
            store.setKv("notices", "legacy-big", "x".repeat(KV_VALUE_MAX_CHARS + 1));
            assert.equal((store.getKv("notices", "legacy-big") as string).length, KV_VALUE_MAX_CHARS + 1);
            assert.throws(
                () => store.setKv("notices", "huge", "x".repeat(5 * 1024 * 1024)),
                /4194304 bytes/,
            );
        } finally {
            try { store.close(); } catch { /* already closed */ }
        }
    };
    const dirA = mkdtempSync(join(testRoot, "a4-cap-"));
    const dirB = mkdtempSync(join(testRoot, "a4-legacy-"));
    try {
        capAt(dirA, "1");
        legacyAt(dirB);
    } finally {
        if (saved === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = saved;
        rmBestEffort(dirA);
        rmBestEffort(dirB);
    }
});

test("A5: the identity row's metadata_json is sanitized to identity keys — the runtime bag (handoffReply/handoffResponse chat stashes, effectiveConfig, cacheLedger) never lands", () => {
    const bag: Record<string, unknown> = {
        egressAuthority: true,
        pluginAgent: "pi",
        derivedFromSessionId: "parent-1",
        egressFlowUnreadable: true,
        lastModel: "qwen3.8-27b",
        reportedWindow: 1_000_000,
        handoffReply: { request: "r1", rows: [{ id: "h_1", role: "assistant", contentType: "text", text: "x".repeat(200_000) }] },
        handoffResponse: { messages: [{ content: "y".repeat(200_000) }] },
        effectiveConfig: { model: "m", params: { a: 1, b: 2, c: "z".repeat(5000) } },
        cacheLedger: { hits: 1, misses: 2 },
        outputBudgetHighWater: 8192,
        publicSnapshotStoredRefs: ["a", "b"],
    };
    const out = sanitizeEgressIdentityMetadata(bag);
    assert.deepEqual(
        Object.keys(out).sort(),
        [...EGRESS_IDENTITY_METADATA_KEYS].sort(),
        "exactly the whitelist keys land",
    );
    assert.equal(out.egressAuthority, true);
    assert.equal(out.pluginAgent, "pi");
    assert.equal(out.egressFlowUnreadable, true);
    assert.equal(out.lastModel, "qwen3.8-27b");
    for (const k of ["handoffReply", "handoffResponse", "effectiveConfig", "cacheLedger", "outputBudgetHighWater", "publicSnapshotStoredRefs"]) {
        assert.equal(out[k], undefined, `${k} must NOT land in the identity row`);
    }
    // absent optional keys are dropped, not undefined-stamped
    assert.deepEqual(sanitizeEgressIdentityMetadata({}), { egressAuthority: true });
    assert.ok(JSON.stringify(out).length < 512, "the sanitized bag stays tiny (identity, not chat content)");
});

// ---------------------------------------------------------------------------
// A6: prefix-affinity persistence — eg mode is memory-only (KDD #25)
// ---------------------------------------------------------------------------

const A6_ENTRY = { sessionId: "s-legacy", depth: 2, tailHash: "th", itemHashes: ["a", "b"], lastSeen: 1000 };

async function affinityArm(plane: string): Promise<void> {
    const savedPlane = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    const savedXdg = process.env.XDG_STATE_HOME;
    const dir = mkdtempSync(join(testRoot, `a6-${plane}-`));
    process.env.BILI_ROLLOUT_EGRESS_PLANE = plane;
    process.env.XDG_STATE_HOME = dir;
    const stateFile = join(dir, "billion-context", "prefix-affinity.json");
    const dbPath = join(dir, "sessions", "index.db");
    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    _resetAffinityPersistForTest();
    const original = JSON.stringify({ version: 1, entries: [A6_ENTRY] });
    mkdirSync(join(dir, "billion-context"), { recursive: true });
    writeFileSync(stateFile, original);
    try {
        await hydrateAffinityUnified();
        const snapshotIds = prefixAffinity.exportSnapshot().map((e) => e.sessionId);
        assert.ok(snapshotIds.includes("s-legacy"), "the in-memory import works in both modes");
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const rows = db.prepare("SELECT value_json FROM kv_store WHERE namespace = 'prefix-affinity'").all() as { value_json: string }[];
            if (plane === "1") assert.equal(rows.length, 0, "eg: the one-time file→kv migration is gated (KDD #25) — the chain table never lands in kv_store");
            else assert.equal(rows.length, 1, "legacy: the one-time file→kv migration still runs");
        } finally { db.close(); }
        // a new mutation, the debounce window, and the shutdown flush
        prefixAffinity.note("s-new", 1, "tn", ["c"], false);
        scheduleAffinityPersist();
        await new Promise((r) => setTimeout(r, 2000));
        await flushPrefixAffinity();
        if (plane === "1") {
            assert.equal(readFileSync(stateFile, "utf8"), original, "eg: the legacy file is never rewritten");
            const db2 = new DatabaseSync(dbPath, { readOnly: true });
            try {
                assert.equal((db2.prepare("SELECT 1 FROM kv_store WHERE namespace = 'prefix-affinity'").all() as unknown[]).length, 0, "eg: the debounce window and the shutdown flush stay dry");
            } finally { db2.close(); }
        } else {
            const db2 = new DatabaseSync(dbPath, { readOnly: true });
            try {
                const rows2 = db2.prepare("SELECT value_json FROM kv_store WHERE namespace = 'prefix-affinity'").all() as { value_json: string }[];
                assert.equal(rows2.length, 1, "legacy: still exactly one row");
                assert.ok(rows2[0].value_json.includes("s-new"), "legacy: the kv rewrite lands the new chain");
            } finally { db2.close(); }
        }
    } finally {
        _resetAffinityPersistForTest();
        store.cancelAll();
        if (savedPlane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedPlane;
        if (savedXdg === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = savedXdg;
    }
}

test("A6 (dual gate): eg mode keeps prefix-affinity memory-only (no kv row, no file rewrite); legacy mode is unchanged (migration + kv persist)", async () => {
    await affinityArm("1");
    await affinityArm("0");
});

// ---------------------------------------------------------------------------
// B: fresh-DB invariants end to end (real server, pinned plugin lane)
// ---------------------------------------------------------------------------

const SAVED_PLANE = process.env.BILI_ROLLOUT_EGRESS_PLANE;

// #9732: anchored-incremental resend. The proxy stamps its response reply with
// `dir="res"`; echo that stamped reply back as the fork point and send only the
// append-only delta, so the gate sees an anchored / anchor-lost hit instead of a
// bootstrap against a non-empty ledger (#9633 retired the full-history path).
const stampedReply = new Map<string, { content: string; sentLen: number }>();

async function harness(plane: string, { debug = false, log = false, status = 200 } = {}): Promise<{ dir: string; store: SessionStore; base: string; origin: string; close: () => Promise<void> }> {
    const dir = mkdtempSync(join(testRoot, "b-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = plane;
    _resetSessionsForTest();
    _resetPluginStateForTest();
    resetToolRingForTest();
    stampedReply.clear();
    setLogCapture(null);
    const store = new SessionStore({ dir: dir + "/sessions", enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    _setForTest({});
    const upstream = http.createServer((req, res) => {
        req.on("data", () => {});
        req.on("end", () => {
            res.writeHead(status, { "content-type": "application/json", "set-cookie": "fixture=1" });
            if (status >= 400) {
                res.end(JSON.stringify({ error: { message: "fixture rejected request" } }));
                return;
            }
            res.end(JSON.stringify({ id: "chat_test", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const addr = upstream.address();
    assert(addr && typeof addr === "object");
    const upstreamUrl = `http://127.0.0.1:${addr.port}`;
    const proxy = await startServer({ port: 0, host: "127.0.0.1", upstream: upstreamUrl, routes: { [upstreamUrl]: { models: { [MODEL]: { context: 400000 } } } }, modelContextLimit: 400000, kernelConfig: defaultConfig(400000), compress: { injectTool: false, injectNudge: false, preserveRecentMessages: 1, preserveRecentTokens: 0, minCompressRangeChars: 100 }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log, debug, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] } } as ProxyOptions);
    await once(proxy, "listening");
    const paddr = proxy.address();
    assert(paddr && typeof paddr === "object");
    return {
        dir,
        store,
        origin: `http://127.0.0.1:${paddr.port}`,
        base: `http://127.0.0.1:${paddr.port}/bili/${upstreamUrl}/v1/chat/completions`,
        close: async () => {
            store.cancelAll();
            proxy.close();
            proxy.closeIdleConnections?.();
            upstream.close();
            upstream.closeIdleConnections?.();
            await Promise.all([once(proxy, "close"), once(upstream, "close")]);
        },
    };
}

const m = (role: "user" | "assistant", i: number) => ({ role, content: `message-${i} ${"x".repeat(32)}-${i}` });
const HISTORY = [m("user", 1), m("assistant", 2), m("user", 3), m("assistant", 4), m("user", 5)];

async function turn(base: string, convId: string, messages: unknown[], expectedStatus = 200): Promise<void> {
    const echo = stampedReply.get(convId);
    assert.ok(!echo || messages.length >= echo.sentLen, `turn(${convId}): the branch shrank to ${messages.length} but the tracked reply was booked at ${echo?.sentLen} — post [anchor+delta] directly after a fold (#8994)`);
    const sendMessages: unknown[] = echo && messages.length >= echo.sentLen
        ? [{ role: "assistant", content: echo.content }, ...messages.slice(echo.sentLen)]
        : messages;
    const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": convId },
        body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream: false, messages: sendMessages, biliMsgIds: sendMessages.map((_, i) => `${convId}-id-${i}`) }),
    });
    const text = await res.text();
    assert.equal(res.status, expectedStatus, `turn ${convId}: ${res.status} ${text.slice(0, 300)}`);
    try {
        const reply = (JSON.parse(text) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content;
        if (typeof reply === "string" && reply.includes('dir="res"')) stampedReply.set(convId, { content: reply, sentLen: messages.length });
    } catch { /* error / non-JSON body — nothing to track */ }
}

/** The egress record lands at the debounced SAVE — wait for two quiet flushes
 *  (same settle discipline as egress-authority-pinned.test.ts). */
async function settle(store: SessionStore, sid: string): Promise<void> {
    const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
    assert.equal(await race(store.afterNextFlush(sid), 10_000), true, "first debounced flush landed");
    assert.equal(await race(store.afterNextFlush(sid), 10_000), true, "second flush settled");
}

function readOnlyDb(p: string): InstanceType<typeof DatabaseSync> {
    return new DatabaseSync(p, { readOnly: true });
}

for (const options of [{ debug: false, status: 200 }, { debug: false, status: 422 }, { debug: true, status: 200 }]) {
    test(`egress_debug records HTTP ${options.status} and filtered response headers with debug=${options.debug}`, async () => {
        const h = await harness("1", { ...options, log: true });
        let headerLogCount = 0;
        setLogCapture((_level, message) => {
            if (message.includes("← upstream response headers:")) headerLogCount++;
        });
        try {
            await turn(h.base, "evidence", HISTORY.slice(0, 3), options.status);
            assert.equal(headerLogCount, options.debug ? 1 : 0, "only verbose mode emits the response header log");
            const db = readOnlyDb(join(h.dir, "sessions", "index.db"));
            try {
                const rows = db.prepare("SELECT status, resp_headers FROM egress_debug WHERE session_id = ?").all("evidence");
                assert.equal(rows.length, 1, "the response completes the original request row");
                assert.equal(rows[0].status, options.status, JSON.stringify(rows[0]));
                assert.ok(typeof rows[0].resp_headers === "string");
                const headers = JSON.parse(rows[0].resp_headers);
                assert.equal(headers["content-type"], "application/json");
                assert.equal(headers["set-cookie"], "<masked 9 chars>");
                assert.equal(headers.connection, undefined);
            } finally { db.close(); }
        } finally {
            setLogCapture(null);
            await h.close();
        }
    });
}

test("B1: fresh eg-mode database after a real pinned lane — the 8 core+egress tables + the evidence table, identity row first request, no big kv blobs", async () => {
    // egress_debug (2026-11-30 owner ruling) is created ONLY under the
    // egress-plane gate — pin the gate on BEFORE the harness creates the
    // fresh DB so the expected table set below is deterministic.
    const savedGate = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const h = await harness("1");
    try {
        // --- the identity row lands with the FIRST request (before any flush)
        await turn(h.base, "p1", HISTORY.slice(0, 3));
        {
            const db = readOnlyDb(join(h.dir, "sessions", "index.db"));
            try {
                const row = db.prepare("SELECT * FROM sessions").all() as Record<string, unknown>[];
                assert.equal(row.length, 1, "the first armed request lands exactly one sessions row (synchronously, pre-flush)");
                assert.equal(row[0].session_id, "p1");
                assert.equal(JSON.parse(String(row[0].metadata_json)).egressAuthority, true, "first row already carries egressAuthority=true");
                assert.equal(row[0].namespace, "dsh", "identity columns mirror the ingest mapping (pluginAgent → namespace)");
                const flow = db.prepare("SELECT COUNT(*) AS n FROM egress_flow").get() as { n: number };
                assert.ok(flow.n >= 3, "the op log holds the bootstrap rows (eg tables write first, as before)");
            } finally { db.close(); }
        }
        await turn(h.base, "p1", HISTORY.slice(0, 5));
        await settle(h.store, "p1");
        // --- the full fresh-DB invariant (acceptance criterion 1)
        const db = readOnlyDb(join(h.dir, "sessions", "index.db"));
        try {
            const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
                .map((r) => r.name).filter((n) => !n.startsWith("sqlite_")).sort();
            assert.deepEqual(tables, [...EG_CORE_TABLES, "egress_debug"].sort(), `fresh eg db after real traffic has the 8 core+egress tables + egress_debug (got ${tables.join(", ")})`);
            // kv: only small config rows; the three big blobs must not exist
            // (kv is the primary; the legacy file is the pre-hydration fallback
            // — assert both paths are dry in eg mode)
            const kv = db.prepare("SELECT namespace, key, value_json FROM kv_store").all() as { namespace: string; key: string; value_json: string }[];
            for (const row of kv) {
                assert.ok(!["session-order", "plugin-conversations"].includes(row.namespace), `retired blob namespace ${row.namespace} must not be written in eg mode`);
                if (row.namespace === "prefix-affinity") {
                    assert.fail("prefix-affinity must not be written for an identified client in eg mode (the #1486 branch is gated)");
                }
                if (!KV_VALUE_WHITELIST.has(`${row.namespace}|${row.key}`)) {
                    assert.ok(row.value_json.length <= KV_VALUE_MAX_CHARS, `kv row ${row.namespace}|${row.key} = ${row.value_json.length} chars exceeds the ${KV_VALUE_MAX_CHARS} cap`);
                }
            }
            // session_ext: pf:state (the K1 exemption) + usage:stats (the
            // bounded usage-stats materialization) + bili:state (#9413 proxy-state
            // snapshot) + egress:lastAnchorRid (#9076 issued anchor) — all bounded
            const ext = db.prepare("SELECT key, value_json FROM session_ext WHERE session_id = 'p1'").all() as { key: string; value_json: string }[];
            for (const row of ext) {
                assert.ok(["pf:state", "usage:stats", "bili:state", "egress:lastAnchorRid", "kstate:nudge"].includes(row.key), `unexpected session_ext key ${row.key} for the egress-on session`);
                assert.ok(row.value_json.length <= 2048, `session_ext ${row.key} = ${row.value_json.length} chars must stay bounded`);
            }
            // the sessions row survived the turns (per-turn upsert, one row)
            const rows = db.prepare("SELECT * FROM sessions").all() as Record<string, unknown>[];
            assert.equal(rows.length, 1, "still exactly one sessions row after two turns");
            const rowMeta = JSON.parse(String(rows[0].metadata_json)) as Record<string, unknown>;
            assert.equal(rowMeta.egressAuthority, true);
            // KDD #25: the identity row carries identity keys ONLY — no chat
            // content stashes from the runtime bag (handoffReply etc.)
            const allowed = new Set(EGRESS_IDENTITY_METADATA_KEYS);
            for (const k of Object.keys(rowMeta)) {
                assert.ok(allowed.has(k), `unexpected metadata key in the identity row: ${k}`);
            }
            // the egress tables carried the whole conversation
            const flow = db.prepare("SELECT COUNT(*) AS n FROM egress_flow").get() as { n: number };
            assert.ok(flow.n >= 5, `egress flow holds the seeded cells (got ${flow.n})`);
            assert.ok(!existsSync(join(h.dir, "billion-context", "plugin-conversations.json")), "no legacy plugin-conversations file in eg mode");
            assert.ok(!existsSync(join(h.dir, "billion-context", "prefix-affinity.json")), "no legacy prefix-affinity file in eg mode (identified client, gated)");
        } finally { db.close(); }
    } finally {
        if (savedGate === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedGate;
        await h.close();
    }
});

test("B2 (dual gate): a fresh LEGACY-mode database still persists the route table and the identified-client affinity chain", async () => {
    const h = await harness("0");
    try {
        await turn(h.base, "l1", HISTORY.slice(0, 5));
        await settle(h.store, "l1");
        // affinity persistence is debounced (~500 ms) — give it a quiet beat
        await new Promise((r) => setTimeout(r, 1500));
        const db = readOnlyDb(join(h.dir, "sessions", "index.db"));
        try {
            const kv = db.prepare("SELECT namespace, key FROM kv_store").all() as { namespace: string; key: string }[];
            const namespaces = new Set(kv.map((r) => r.namespace));
            assert.ok(namespaces.has("plugin-conversations") || existsSync(join(h.dir, "billion-context", "plugin-conversations.json")),
                "legacy mode still persists the conversation route table (the gate is eg-mode only)");
            assert.ok(namespaces.has("prefix-affinity") || existsSync(join(h.dir, "billion-context", "prefix-affinity.json")),
                "legacy mode still persists the identified-client affinity chain (kv after hydration, legacy file otherwise; the gate is eg-mode only)");
            const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
                .map((r) => r.name).filter((n) => !n.startsWith("sqlite_"));
            assert.ok(tables.includes("l1_world"), "legacy mode still creates the legacy tables (gate off → full DDL)");
        } finally { db.close(); }
    } finally {
        await h.close();
    }
});

// ---------------------------------------------------------------------------
// C: the 7-table gate must not strand lifecycle maintenance (KDD #25)
// ---------------------------------------------------------------------------

function openEgStore(dir: string): UnifiedStore {
    // Fresh egress-mode database: the gate ON, so migrateSchema creates
    // exactly the 7 core+egress tables (none of the 12 legacy ones).
    const saved = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    let store: UnifiedStore;
    try {
        store = UnifiedStore.open(join(dir, "index.db"));
    } finally {
        if (saved === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = saved;
    }
    return store;
}

test("C1 (KDD #25 gate): deleteSession on a 7-table instance — the identity row and the op log both die", () => {
    const dir = mkdtempSync(join(testRoot, "c1-"));
    const store = openEgStore(dir);
    const db = (store as unknown as { db: Db }).db;
    try {
        store.ensureEgressIdentity(identityInput("c1-s1"));
        db.prepare(
            `INSERT INTO egress_flow (session_id, op_seq, rid, row_type, msgid, payload, bytes, created_at)
             VALUES ('c1-s1', 1, 1, 'I', 'egress-system', '{"t":1}', '7', 1000)`,
        ).run();
        db.prepare(
            `INSERT INTO egress_flow (session_id, op_seq, rid, row_type, msgid, payload, bytes, created_at)
             VALUES ('c1-s1', 2, 2, 'I', 'm1', '{"t":2}', '7', 1000)`,
        ).run();
        // Pre-gate this threw on the missing messages table and rolled the
        // whole transaction back — silently keeping every row of the session.
        store.deleteSession("c1-s1");
        const n = (t: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
        assert.equal(n("sessions"), 0, "the identity row dies");
        assert.equal(n("session_ext"), 0, "ext rows die");
        assert.equal(n("egress_flow"), 0, "the op log dies");
    } finally {
        try { store.close(); } catch { /* already closed */ }
        rmBestEffort(dir);
    }
});

test("C2 (KDD #25 gate): gc on a 7-table instance — the legacy CAS sweep is skipped, not a crash; legacy arm still sweeps", () => {
    const dir = mkdtempSync(join(testRoot, "c2-"));
    let store = openEgStore(dir);
    let db = (store as unknown as { db: Db }).db;
    try {
        store.ensureEgressIdentity(identityInput("c2-s1"));
        db.prepare(
            `INSERT INTO egress_flow (session_id, op_seq, rid, row_type, msgid, payload, bytes, created_at)
             VALUES ('c2-s1', 1, 1, 'I', 'm1', '{"t":2}', '7', 1000)`,
        ).run();
        // Pre-gate this threw on the missing content table (the zero-ref
        // report) and the whole gc run aborted as a silent no-op.
        const r = store.gc({ archiveAfterDays: 30, archiveDir: join(dir, "gc"), now: Date.now() });
        assert.deepEqual(r, { archived: 0, contentRowsDeleted: 0 }, "gc completes on a 7-table instance");
        try { store.close(); } catch { /* already closed */ }
        // Legacy arm in the SAME directory (probe-first convergence brings
        // the 12 tables back): the sweep must run again and collect.
        store = openLegacyStore(dir);
        db = (store as unknown as { db: Db }).db;
        db.prepare(`INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES ('c2h', 1, 0, 'sha256', x'00')`).run();
        const r2 = store.gc({ archiveAfterDays: 30, archiveDir: join(dir, "gc"), now: Date.now() });
        assert.equal(r2.contentRowsDeleted, 1, "the converged legacy sweep collects the zero-ref row");
        assert.equal(Number((db.prepare(`SELECT COUNT(*) AS n FROM content`).get() as { n: number }).n), 0);
    } finally {
        try { store.close(); } catch { /* already closed */ }
        rmBestEffort(dir);
    }
});

test("C3 (KDD #25 gate): gcPlan on a 7-table instance — the zero-ref report is empty, not a crash", () => {
    const dir = mkdtempSync(join(testRoot, "c3-"));
    const store = openEgStore(dir);
    const db = (store as unknown as { db: Db }).db;
    try {
        store.ensureEgressIdentity(identityInput("c3-s1"));
        db.prepare(
            `INSERT INTO egress_flow (session_id, op_seq, rid, row_type, msgid, payload, bytes, created_at)
             VALUES ('c3-s1', 1, 1, 'I', 'm1', '{"t":2}', '7', 1000)`,
        ).run();
        const plan = store.gcPlan(30);
        assert.equal(plan.zeroRefRows, 0, "no content table → an empty report");
        assert.equal(plan.candidates.length, 0, "the egress-on identity row is archive-ineligible");
    } finally {
        try { store.close(); } catch { /* already closed */ }
        rmBestEffort(dir);
    }
});

test("C4: legacy instance — deleteSession still sweeps the projection (the gate is off there)", () => {
    const dir = mkdtempSync(join(testRoot, "c4-"));
    const store = openLegacyStore(dir);
    const db = (store as unknown as { db: Db }).db;
    try {
        store.ensureEgressIdentity(identityInput("c4-s1"));
        db.prepare(`INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES ('c4h', 3, 1, 'sha256', x'616263')`).run();
        db.prepare(
            `INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash, identity, retired_at, ts)
             VALUES ('c4-s1', 1, 'm1', NULL, NULL, 'user', 'message', 'c4h', '', NULL, NULL)`,
        ).run();
        store.deleteSession("c4-s1");
        const n = (t: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
        assert.equal(n("messages"), 0, "the message projection is swept");
        assert.equal(n("content"), 0, "the released CAS row is collected");
        assert.equal(n("sessions"), 0, "the identity row dies");
    } finally {
        try { store.close(); } catch { /* already closed */ }
        rmBestEffort(dir);
    }
});

// ---------------------------------------------------------------------------
// C5: the identity row is refreshed on EVERY egress-on turn — armed or
// latched-record-only. Field bug: the pi+reasoning wire made the full-resend
// pin bail, every later turn ran record-only, and the armed-only upsert left
// the sessions row's title NULL forever (flow rows kept accumulating).
// ---------------------------------------------------------------------------

function makeSession(id: string, meta: Record<string, unknown>): Session {
    return { id, metadata: {}, meta, createdAt: 1, lastSeen: 1 } as unknown as Session;
}

test("C5: a latched record-only turn still refreshes the identity row (title lands without re-arming)", () => {
    const dir = mkdtempSync(join(testRoot, "c5-"));
    const store = openEgStore(dir);
    const db = (store as unknown as { db: Db }).db;
    try {
        const sid = "c5-s1";
        const noop = (_l: string, _m: string) => {};
        // Turn 1 — ARMED, empty flow: bootstrap. The latch is claimed and the
        // identity row lands (the lane derives the title AFTER the resolve
        // call, so the first row carries title=null).
        const s1 = makeSession(sid, { protocol: "openai", label: sid, title: null, hostTitle: null, upstreamOrigin: "http://127.0.0.1:1" });
        const r1 = resolveEgressAuthority({ session: s1, st: store, sessionId: sid, core: [], log: noop, armed: true });
        assert.equal(r1.bootstrapping, true, "turn 1 bootstraps the empty flow");
        assert.equal(s1.metadata["egressAuthority"], true, "the latch is claimed on the armed turn");
        let row = db.prepare(`SELECT title, metadata_json FROM sessions WHERE session_id = ?`).get(sid) as { title: string | null; metadata_json: string };
        assert.equal(row.title, null, "title not derived yet on turn 1");
        assert.equal(JSON.parse(row.metadata_json).egressAuthority, true, "the latch PERSISTS in the row (load restores it from metadata_json)");
        // The turn-1 record (what the lane's record call appends).
        store.egressAppendTurn(sid, [{ type: "I", rid: 1, msgid: "m1", after: null, tokens: 5, typeTag: "text", bytes: "hello" }], 0, Date.now());
        // Turn 2 — the pin FAILED this turn (host declared no ids): the lane
        // calls the seam with armed=false. The record-only path must STILL
        // refresh the identity row (meta.title now carries the lane's
        // turn-1-derived value).
        const s2 = makeSession(sid, { protocol: "openai", label: sid, title: "what is 2+2", hostTitle: null, upstreamOrigin: "http://127.0.0.1:1" });
        s2.metadata["egressAuthority"] = true;
        const r2 = resolveEgressAuthority({ session: s2, st: store, sessionId: sid, core: [], log: noop, armed: false });
        assert.equal(r2.bootstrapping, false, "turn 2 is not a bootstrap");
        const row2 = db.prepare(`SELECT title, meta_json FROM sessions WHERE session_id = ?`).get(sid) as { title: string | null; meta_json: string };
        assert.equal(row2.title, "what is 2+2", "the latched record-only turn refreshed the title (armed-only upsert left it NULL forever)");
        assert.equal(JSON.parse(row2.meta_json).title, "what is 2+2", "meta_json mirrors the title");
    } finally {
        try { store.close(); } catch { /* already closed */ }
        rmBestEffort(dir);
    }
});

test("C5b: a NON-latched record-only turn does not create the row (plain proxy posture unchanged)", () => {
    const dir = mkdtempSync(join(testRoot, "c5b-"));
    const store = openEgStore(dir);
    const db = (store as unknown as { db: Db }).db;
    try {
        const sid = "c5b-s1";
        const noop = (_l: string, _m: string) => {};
        const s = makeSession(sid, { protocol: "openai", label: sid, title: null, hostTitle: null, upstreamOrigin: null });
        resolveEgressAuthority({ session: s, st: store, sessionId: sid, core: [], log: noop, armed: false });
        const n = Number((db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE session_id = ?`).get(sid) as { n: number }).n);
        assert.equal(n, 0, "no identity row for a record-only session that never armed");
    } finally {
        try { store.close(); } catch { /* already closed */ }
        rmBestEffort(dir);
    }
});

test.after(() => {
    if (SAVED_PLANE === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = SAVED_PLANE;
});
