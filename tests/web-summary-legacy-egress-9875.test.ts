/** #9875: on an UPGRADE install (the legacy tables are already present, so
 *  `legacyTablesPresent` is true — modelled here by BILI_TEST_FORCE_FULL_DDL=1
 *  with egressPlane ON), webSummaryRows() takes the LEGACY branch. That branch
 *  hardcoded `egressRecords: 0`, so every egress-on session (no `blocks` rows,
 *  empty stats_json — the unified leg is frozen for armed sessions) became an
 *  isEmptyStub() and vanished from the web list.
 *
 *  Pinned here, both directions:
 *   - a legacy-present store counts the egress_state non-head rows (the same
 *     rule as the 7-table branch: head rows 'egress-system'/'egress-tools' are
 *     excluded) → an egress session with real messages is visible;
 *   - an egress session that ONLY has head rows counts 0 (no fabrication);
 *   - a plain legacy session (no egress rows) counts 0 and stays listed.
 *  The 7-table path is pinned by tests/egress-7table-session-list.test.ts.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "eg9875-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { buildSessionList } from "../src/web/sessions-data.ts";

function openStore(dir: string): InstanceType<typeof SessionStore> {
    const s = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(s);
    return s;
}

const core = (id: string, role: "user" | "assistant", text: string, wireIndex: number) =>
    ({ id, role, content: [{ type: "text", text }], wireIndex, contentType: "text" }) as never;

const mkLegacySession = (id: string): LegacySessionLike => ({
    id,
    createdAt: 1_000,
    lastSeen: 2_000,
    meta: { protocol: "openai" },
    stats: { requests: 3, contextTokens: 50 },
    metadata: { label: `label-${id}` },
    state: { blocks: [], nextBlockId: 1, nextRunId: 1, messageRefs: { byRaw: {}, byRef: {} } },
    blockContents: new Map(),
    lastMessages: [{ id: "m1", role: "user", contentType: "text", text: "legacy hello" }],
    lastMessagesFolded: false,
    pluginSnapshot: undefined,
} as unknown as LegacySessionLike);

function ensureIdentity(store: InstanceType<typeof SessionStore>, sid: string, title: string): void {
    store.egressOpLogStore()!.ensureEgressIdentity({
        sessionId: sid, parentSessionId: null, protocol: "openai", label: "cli",
        title, hostTitle: null, namespace: "proxy", origin: null,
        createdAt: 1_000, updatedAt: 1_000, metaJson: "{}",
        metadataJson: JSON.stringify({ egressAuthority: true }),
    });
}

test("#9875: legacy-present store counts egress_state rows (egress session stays visible)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eg9875-pos-"));
    const store = openStore(dir);
    try {
        const st = store.egressOpLogStore()!;
        assert.equal(store.unifiedWebSummaries() !== null, true, "legacy-present unified store serves web summaries");
        const sid = "eg9875-egress-1";
        ensureIdentity(store, sid, "eg9875 title");
        recordEgressTurn(planEgressTurn({
            store: st, sessionId: sid, prev: undefined,
            conversation: [core("u0", "user", "hello", 0), core("a0", "assistant", "hi", 1)],
            systemText: "sys", nowMs: 1_000,
        }));

        const rows = store.unifiedWebSummaries();
        assert.ok(Array.isArray(rows), "unifiedWebSummaries non-null");
        const row = rows!.find((r) => r.sessionId === sid);
        assert.ok(row, "the egress session row is listed");
        assert.ok((row!.egressRecords ?? 0) > 0, `egressRecords must count the recorded egress rows (got ${row!.egressRecords})`);
        const list = await buildSessionList();
        assert.ok(list.some((s) => s.id === sid), "the egress session is not hidden as an empty stub");
    } finally {
        _resetStoreForTest();
        store.closeQuietly();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#9875: head rows only (egress-system / egress-tools) count 0 — no fabricated egressRecords", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eg9875-head-"));
    const store = openStore(dir);
    try {
        const st = store.egressOpLogStore()!;
        const sid = "eg9875-heads-1";
        ensureIdentity(store, sid, "eg9875 head-only");
        recordEgressTurn(planEgressTurn({
            store: st, sessionId: sid, prev: undefined,
            conversation: [], systemText: "sys", toolsInput: "[]", nowMs: 1_000,
        }));

        const rows = store.unifiedWebSummaries();
        assert.ok(Array.isArray(rows), "unifiedWebSummaries non-null");
        const row = rows!.find((r) => r.sessionId === sid);
        assert.ok(row, "the identity row is listed");
        assert.equal(row!.egressRecords, 0, "head rows are excluded from the egress record count");
        const list = await buildSessionList();
        assert.ok(!list.some((s) => s.id === sid), "a head-only session is still an empty stub (hidden)");
    } finally {
        _resetStoreForTest();
        store.closeQuietly();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#9875: a plain legacy session (no egress rows) counts 0 and stays listed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eg9875-legacy-"));
    const store = openStore(dir);
    try {
        const sid = "eg9875-legacy-1";
        assert.equal(store.egressOpLogStore()!.ingestSession(planIngest(mkLegacySession(sid))), true, "legacy ingest succeeded");

        const rows = store.unifiedWebSummaries();
        assert.ok(Array.isArray(rows), "unifiedWebSummaries non-null");
        const row = rows!.find((r) => r.sessionId === sid);
        assert.ok(row, "the legacy session row is listed");
        assert.equal(row!.egressRecords, 0, "a legacy session has no egress records");
        const list = await buildSessionList();
        assert.ok(list.some((s) => s.id === sid), "a non-empty legacy session stays visible");
    } finally {
        _resetStoreForTest();
        store.closeQuietly();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
