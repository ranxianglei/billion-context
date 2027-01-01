/**
 * #9413: the proxy-state snapshot row (session_ext "bili:state") — the
 * bounded materialized snapshot of the usage anchor + self-heal record that
 * the frozen eg sessions row (KDD #25 identity-only) cannot carry.
 *
 * Coverage (storage layer, src/storage/proxy-state.ts):
 *   S. roundtrip (via the UnifiedStore delegation — the production path),
 *      overwrite semantics, validation throws (empty / unknown field /
 *      malformed anchor / malformed selfHeal), the 512-char budget, missing
 *      row = null, corrupt rows throw loudly (never a silent empty read),
 *      best-effort warn-once per session, deleteEgressOps cleanup.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { UnifiedStore } from "../src/storage/store.ts";
import {
    PROXY_STATE_KEY,
    PROXY_STATE_MAX_CHARS,
    readProxyState,
    writeProxyState,
    writeProxyStateBestEffort,
    type ProxyStateValue,
} from "../src/storage/proxy-state.ts";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";
const testRoot = mkdtempSync(join(tmpdir(), "bili-proxy-state-"));
test.after(() => {
    try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* leaked temp dir is harmless */ }
});

function openEgStore(dir: string): UnifiedStore {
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

type RawDb = Parameters<typeof readProxyState>[0];
function rawDb(store: UnifiedStore): RawDb {
    return (store as unknown as { db: RawDb }).db;
}

function insertRawRow(store: UnifiedStore, sid: string, valueJson: string): void {
    rawDb(store)
        .prepare("INSERT INTO session_ext (session_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)")
        .run(sid, PROXY_STATE_KEY, valueJson, Date.now());
}

test("S1: roundtrip via the store delegation (the production path); a second write overwrites, never duplicates", () => {
    const store = openEgStore(mkdtempSync(join(testRoot, "s1-")));
    const value: ProxyStateValue = {
        anchor: { tok: 454278, src: "usage" },
        selfHeal: { detected: "nudge-idle", action: "suppress-nudge", since: 1798226838694 },
    };
    store.writeProxyState("s1", value);
    assert.deepEqual(store.readProxyState("s1"), value);
    const replaced: ProxyStateValue = { anchor: { tok: 9, src: "estimate" } };
    store.writeProxyState("s1", replaced);
    assert.deepEqual(store.readProxyState("s1"), replaced, "one row per (session, key) — overwrite, not append");
    const rows = rawDb(store).prepare("SELECT COUNT(*) AS n FROM session_ext WHERE session_id = ? AND key = ?").get("s1", PROXY_STATE_KEY) as { n: number };
    assert.equal(rows.n, 1);
});

test("S2: malformed values throw on write — empty, unknown field, bad anchor, bad selfHeal", () => {
    const store = openEgStore(mkdtempSync(join(testRoot, "s2-")));
    assert.throws(() => store.writeProxyState("s2", {}), /empty value/);
    assert.throws(() => store.writeProxyState("s2", { bogus: 1 } as unknown as ProxyStateValue), /unknown field/);
    assert.throws(() => store.writeProxyState("s2", { anchor: { tok: 0, src: "usage" } }), /anchor/);
    assert.throws(() => store.writeProxyState("s2", { anchor: { tok: -5, src: "usage" } }), /anchor/);
    assert.throws(() => store.writeProxyState("s2", { anchor: { tok: 1.5, src: "usage" } }), /anchor/);
    assert.throws(() => store.writeProxyState("s2", { anchor: { tok: 10, src: "guessed" } } as unknown as ProxyStateValue), /anchor/);
    assert.throws(() => store.writeProxyState("s2", { selfHeal: { detected: "x", action: "y" } as unknown as ProxyStateValue["selfHeal"] }), /selfHeal/);
    assert.throws(() => store.writeProxyState("s2", { selfHeal: { detected: "x", action: "y", since: Number.NaN } }), /selfHeal/);
    // the rejected writes left no row behind
    assert.equal(store.readProxyState("s2"), null);
});

test("S3: the 512-char budget holds — an oversized value throws instead of bloating the row", () => {
    const store = openEgStore(mkdtempSync(join(testRoot, "s3-")));
    const fat: ProxyStateValue = { selfHeal: { detected: "d".repeat(PROXY_STATE_MAX_CHARS), action: "suppress-nudge", since: 1 } };
    assert.throws(() => store.writeProxyState("s3", fat), new RegExp(String(PROXY_STATE_MAX_CHARS) + " chars"));
});

test("S4: a missing row reads as null (never a throw — first settlement has not happened yet)", () => {
    const store = openEgStore(mkdtempSync(join(testRoot, "s4-")));
    assert.equal(store.readProxyState("s4-never-written"), null);
});

test("S5: corrupt rows throw loudly on read — damaged bytes are never an empty snapshot", () => {
    const store = openEgStore(mkdtempSync(join(testRoot, "s5-")));
    insertRawRow(store, "s5", "not json {");
    assert.throws(() => store.readProxyState("s5"), /not valid JSON/);
    insertRawRow(store, "s5b", "[1,2]");
    assert.throws(() => readProxyState(rawDb(store), "s5b"), /not a JSON object/);
    insertRawRow(store, "s5c", JSON.stringify({ anchor: { tok: "big", src: "usage" } }));
    assert.throws(() => store.readProxyState("s5c"), /anchor is malformed/);
    insertRawRow(store, "s5d", JSON.stringify({ selfHeal: { detected: 1, action: "x", since: 2 } }));
    assert.throws(() => store.readProxyState("s5d"), /selfHeal is malformed/);
    insertRawRow(store, "s5e", JSON.stringify({}));
    assert.throws(() => store.readProxyState("s5e"), /carries no fields/);
});

test("S6: best-effort write degrades the row, never the caller — false + one warn per session", () => {
    const store = openEgStore(mkdtempSync(join(testRoot, "s6-")));
    const logs: string[] = [];
    const bad: ProxyStateValue = {};
    assert.equal(writeProxyStateBestEffort(rawDb(store), "s6", bad, (m) => logs.push(m)), false);
    assert.equal(writeProxyStateBestEffort(rawDb(store), "s6", bad, (m) => logs.push(m)), false);
    assert.equal(logs.length, 1, "warn-once PER SESSION — the second failure is silent");
    assert.match(logs[0], /proxy-state row for session=s6 not written/);
    assert.match(logs[0], /the live session keeps the truth/);
    // a valid value still lands after a failed one (the row degrades, it is not poisoned)
    assert.equal(writeProxyStateBestEffort(rawDb(store), "s6", { anchor: { tok: 7, src: "usage" } }, (m) => logs.push(m)), true);
    assert.deepEqual(store.readProxyState("s6"), { anchor: { tok: 7, src: "usage" } });
});

test("S7: deleteEgressOps drops the proxy-state row with the rest of the session's egress state", () => {
    const store = openEgStore(mkdtempSync(join(testRoot, "s7-")));
    store.writeProxyState("s7", { anchor: { tok: 1, src: "usage" } });
    assert.notEqual(store.readProxyState("s7"), null);
    store.deleteEgressOps("s7");
    assert.equal(store.readProxyState("s7"), null);
});
