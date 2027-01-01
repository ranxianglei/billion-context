/**
 * #sessions-list-perf benchmark: old full-rebuild list vs new SQL-paged list.
 * Seeds N synthetic sessions with realistic stats/metadata JSON, then times
 * buildSessionPage({pageSize:50}) through both paths (new = probes, old =
 * webListProbes stubbed to null).
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_STORAGE_UNIFIED = "full";
const { mkdtempSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const hermetic = mkdtempSync(join(tmpdir(), "bili-perf-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");

const { SessionStore, _setStoreForTest, _resetStoreForTest } = await import("../src/persist.ts");
const { openSqliteDatabase } = await import("../src/storage/driver.ts");
const { _resetSessionsForTest } = await import("../src/session.ts");
const { buildSessionPage, _resetDiskCacheForTest } = await import("../src/web/sessions-data.ts");

const N = Number(process.env.PERF_N ?? 10000);
const dir = mkdtempSync(join(tmpdir(), "bili-perf-"));
const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
_setStoreForTest(store);
const db = openSqliteDatabase(join(dir, "index.db")).db;

const T0 = 1_700_000_000_000;
const ins = db.prepare("INSERT INTO sessions (session_id, protocol, label, title, host_title, created_at, updated_at, stats_json, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
const insBlk = db.prepare("INSERT INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at) VALUES (?, ?, ?, 0, ?, 1, 100, 'text', 'req', 'user', ?, 0, ?, 100, ?)");
for (let i = 0; i < N; i++) {
    const stats = { requests: 5 + (i % 40), contextTokens: 1000 + i * 7, inputTokens: 5000, outputTokens: 800, cacheRead: 100, cacheWrite: 50 };
    const metadata = {
        clientHint: i % 3 === 0 ? "vscode" : i % 3 === 1 ? "cursor" : "cli",
        title: "Session " + i + " — some long title with unicode 会话标题测试",
        hostTitle: i % 5 === 0 ? "Hosted " + i : null,
        cacheLedger: { agg: { requests: 5 + (i % 40), folds: i % 12, turns: i % 30 } },
        derivedFromSessionId: i % 7 === 0 ? "parent-" + (i - 1) : null,
        extra: "x".repeat(400),
        cacheLedgerFolds: Array.from({ length: Number(process.env.PERF_FOLDS ?? 0) }, (_, k) => ({ fold: k, topic: "fold topic " + k, summary: "s".repeat(240), turns: 12 })),
    };
    ins.run("perf-" + i, i % 2 ? "anthropic" : "openai", i % 4 === 0 ? "L" + (i % 9) : null, "Session " + i, metadata.hostTitle, T0 - i * 60000, T0 - i * 60000, JSON.stringify(stats), JSON.stringify(metadata));
    if (i % 3 === 0) {
        for (let b = 0; b < 3; b++) insBlk.run("perf-" + i, b + 1, "m" + i + "-" + b, b + 1, T0 - i * 60000, JSON.stringify({ topic: "topic-" + b, summary: "summary text ".repeat(20) }), T0 - i * 60000);
    }
}
db.exec("PRAGMA wal_checkpoint(TRUNCATE)");

const time = async (label, fn) => {
    await fn(); // warm
    const t0 = performance.now();
    const r = await fn();
    const ms = performance.now() - t0;
    console.log(label + ": " + ms.toFixed(1) + "ms  (total=" + r.total + ", page=" + r.sessions.length + ")");
    return ms;
};
const q = { page: 1, pageSize: 50 };
const fresh = await time("NEW (SQL-paged)   ", () => buildSessionPage(q));
const orig = store.webListProbes;
store.webListProbes = () => null;
try { await time("OLD (full rebuild)    ", () => buildSessionPage(q)); }
finally { store.webListProbes = orig; }
// deep page (worst case for the old path)
const deep = { page: Math.floor(N / 50), pageSize: 50 };
const f2 = await time("NEW deep page        ", () => buildSessionPage(deep));
store.webListProbes = () => null;
try { await time("OLD deep page         ", () => buildSessionPage(deep)); }
finally { store.webListProbes = orig; }
console.log("speedup page1: " + (0) + "x");
_resetSessionsForTest(); _resetDiskCacheForTest(); _resetStoreForTest(); store.closeQuietly();
try { db.close(); } catch { }
rmSync(dir, { recursive: true, force: true }); rmSync(hermetic, { recursive: true, force: true });
