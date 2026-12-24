process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_STORAGE_UNIFIED = "full";

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { createInitialState, allocateBlockId, allocateRunId, type CompressionBlock, type CompressionState, type CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import {
    rebuildEgressKstateOverlay,
    serializeKstateResidual,
    serializeKstateConstants,
    extractKstateConstants,
    parseKstateConstants,
    KSTATE_CONSTANTS_KEY,
    egressBlockAppend,
    type EgressBlockSnapshot,
} from "../src/storage/egress-block.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { openSqliteDatabase, type SqliteDatabase } from "../src/storage/driver.ts";

const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue9098-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");

function makeBlock(num: number, runNum: number): CompressionBlock {
    return {
        blockId: `b${num}`,
        runId: `r${runNum}`,
        tier: 1,
        topic: `topic-${num}`,
        summary: `summary ${num}`,
        directMessageIds: [`r${num * 2 - 1}`, `r${num * 2}`],
        effectiveMessageIds: [`r${num * 2 - 1}`, `r${num * 2}`],
        directBlockIds: [],
        compressedTokens: 1000,
        createdAt: 1000 + num,
        survivedCount: 0,
        generation: "young",
        active: true,
    };
}

function makeSnap(blk: CompressionBlock): EgressBlockSnapshot {
    return {
        tier: blk.tier,
        coveredRanges: [],
        active: blk.active,
        reaped: false,
        one: null,
        full: JSON.stringify({ text: blk.summary }),
        summaryText: blk.summary,
        runId: blk.runId,
        effectiveMessageIds: [...blk.effectiveMessageIds],
        directMessageIds: [...blk.directMessageIds],
        directBlockIds: [],
        compressedTokens: blk.compressedTokens,
        createdAt: blk.createdAt,
        survivedCount: blk.survivedCount,
        generation: 1,
        expanded: null,
        supersedesBlockId: null,
        block: blk,
    };
}

function makePersistableSession(sessionId: string, nextBlockId: number, nextRunId: number, msgs: BiliMessage[]): never {
    const state = createInitialState();
    state.nextBlockId = nextBlockId;
    state.nextRunId = nextRunId;
    return {
        id: sessionId,
        meta: { protocol: "google" },
        stats: {
            requests: 5, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0,
            cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0,
            retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0,
            storeBytesSaved: 0, rangeRestores: 0,
        },
        metadata: {},
        state,
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
        lastMessages: msgs,
        lastMessagesFolded: false,
        pluginSnapshot: undefined,
        contentStore: undefined,
    } as never;
}

test("#9098: rebuildEgressKstateOverlay derives monotonic floors from replayed blocks so post-cold-load fold mints b9 instead of colliding on b1", () => {
    const blocks = new Map<string, EgressBlockSnapshot>();
    for (let i = 1; i <= 8; i++) {
        const blk = makeBlock(i, Math.ceil(i / 2)); // b1..b8, r1..r4
        blocks.set(blk.blockId, makeSnap(blk));
    }
    const overlay = rebuildEgressKstateOverlay(blocks, []);

    assert.equal(overlay["nextBlockId"], 9, "nextBlockId must advance past b8");
    assert.equal(overlay["nextRunId"], 5, "nextRunId must advance past r4");

    const coldState: CompressionState = createInitialState();
    Object.assign(coldState, overlay);
    assert.equal(allocateBlockId(coldState), "b9", "first post-cold-load fold must mint b9, never b1");
    assert.equal(allocateRunId(coldState), "r5", "first post-cold-load fold must mint r5, never r1");
});

test("#9098: serializeKstateConstants persists nextBlockId/nextRunId via session_ext (and write-only historical residual) while extractKstateConstants stays column-clean", () => {
    const state = createInitialState();
    state.nextBlockId = 12;
    state.nextRunId = 7;

    const residual = JSON.parse(serializeKstateResidual(state)) as Record<string, unknown>;
    assert.equal(residual["nextBlockId"], 12, "#9165: write-only historical residual snapshot includes nextBlockId");
    assert.equal(residual["nextRunId"], 7, "#9165: write-only historical residual snapshot includes nextRunId");

    const constants = serializeKstateConstants(state);
    assert.equal(constants["nextBlockId"], 12);
    assert.equal(constants["nextRunId"], 7);

    const parsed = parseKstateConstants(JSON.parse(JSON.stringify(constants)));
    assert.equal(parsed["nextBlockId"], 12);
    assert.equal(parsed["nextRunId"], 7);

    const fromLegacy = extractKstateConstants(JSON.stringify({ nextBlockId: 99, nextRunId: 88, nextRuleId: 3 }));
    assert.equal(fromLegacy["nextBlockId"], undefined);
    assert.equal(fromLegacy["nextRunId"], undefined);
    assert.equal(fromLegacy["nextRuleId"], 3);
});

test("#9098: live acp_summary_b<N> carrier in egress_state view raises nextBlockId floor even without block replay entries", () => {
    const overlay = rebuildEgressKstateOverlay(
        new Map(),
        [
            {
                rid: 42,
                msgid: "acp_summary_b6",
                type: "text",
                role: "user",
                direction: "req",
                bytes: JSON.stringify({ id: "acp_summary_b6", role: "user", contentType: "text", text: "summary" }),
                tokens: 10,
                ts: 1000,
            },
        ],
    );
    assert.equal(overlay["nextBlockId"], 7);
});

test("#9098: SessionStore cold-load restores nextBlockId/nextRunId past replayed blocks when sessions.next_block_id is frozen at 1, and never regresses higher stored columns", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue9098-"));
    let store: SessionStore = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    let db: SqliteDatabase | null = null;
    try {
        const sidFrozen = "sess-9098-frozen-col";
        const sidHigher = "sess-9098-higher-col";
        const sidExtOnly = "sess-9098-ext-only";
        const sidStaleExt = "sess-9098-stale-ext";
        const carrier: BiliMessage = { id: "acp_summary_b3", role: "user", contentType: "text", text: "summary 3" } as unknown as BiliMessage;
        const plainMsg: BiliMessage = { id: "r1", role: "user", contentType: "text", text: "hello" } as unknown as BiliMessage;

        await store.writeNow(makePersistableSession(sidFrozen, 1, 1, [carrier]));
        await store.writeNow(makePersistableSession(sidHigher, 20, 15, [carrier]));
        await store.writeNow(makePersistableSession(sidExtOnly, 1, 1, [plainMsg]));
        await store.writeNow(makePersistableSession(sidStaleExt, 1, 1, [carrier]));

        const u = store.egressOpLogStore();
        assert.ok(u, "egress op-log store must be active");
        const now = 1_700_000_000_000;
        const b3 = makeBlock(3, 2);

        for (const sid of [sidFrozen, sidHigher, sidStaleExt]) {
            recordEgressTurn({
                store: u,
                sessionId: sid,
                prev: undefined,
                conversation: [carrier as unknown as CoreMessage],
                systemText: "sys",
                nowMs: now,
            });
        }
        recordEgressTurn({
            store: u,
            sessionId: sidExtOnly,
            prev: undefined,
            conversation: [plainMsg as unknown as CoreMessage],
            systemText: "sys",
            nowMs: now,
        });

        // Write pre-fix block rows directly (kstate_json lacks nextBlockId/nextRunId)
        // and session_ext kstate:constants rows for the post-#9151 ext-only & stale-ext cases.
        await store.closeQuietly();
        _resetStoreForTest();
        db = openSqliteDatabase(path.join(dir, "index.db")).db;
        for (const sid of [sidFrozen, sidHigher, sidStaleExt]) {
            egressBlockAppend(
                db,
                sid,
                [{ type: "I", blockId: b3.blockId, snapshot: makeSnap(b3) }],
                JSON.stringify({ nextRuleId: 1 }),
                now,
            );
        }
        db.prepare(
            "INSERT INTO session_ext (session_id, key, value_json, updated_at) VALUES (?, ?, ?, ?) " +
                "ON CONFLICT (session_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        ).run(sidExtOnly, KSTATE_CONSTANTS_KEY, JSON.stringify({ nextBlockId: 12, nextRunId: 7 }), now);
        db.prepare(
            "INSERT INTO session_ext (session_id, key, value_json, updated_at) VALUES (?, ?, ?, ?) " +
                "ON CONFLICT (session_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        ).run(sidStaleExt, KSTATE_CONSTANTS_KEY, JSON.stringify({ nextBlockId: 2, nextRunId: 1 }), now);
        db.close();
        db = null;

        // Cold restart: reopen SessionStore and cold-load all sessions.
        store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
        _setStoreForTest(store);
        assert.ok(await store.waitForReplicas(5000), "unified store ready after cold restart");

        const loadedFrozen = await store.loadAsync(sidFrozen) as { state: CompressionState } | null;
        assert.ok(loadedFrozen, "frozen-column egress session should cold-load");
        assert.equal(loadedFrozen.state.nextBlockId, 4, "frozen sessions.next_block_id=1 must recover to 4 past b3");
        assert.equal(loadedFrozen.state.nextRunId, 3, "frozen sessions.next_run_id=1 must recover to 3 past r2");
        assert.equal(allocateBlockId(loadedFrozen.state), "b4", "next fold after cold-load must allocate b4, never b1");

        const loadedHigher = await store.loadAsync(sidHigher) as { state: CompressionState } | null;
        assert.ok(loadedHigher, "higher-column session should cold-load");
        assert.equal(loadedHigher.state.nextBlockId, 20, "higher stored sessions.next_block_id must never regress downward");
        assert.equal(loadedHigher.state.nextRunId, 15, "higher stored sessions.next_run_id must never regress downward");

        const loadedExtOnly = await store.loadAsync(sidExtOnly) as { state: CompressionState } | null;
        assert.ok(loadedExtOnly, "ext-only egress session should cold-load");
        assert.equal(loadedExtOnly.state.nextBlockId, 12, "session_ext kstate:constants must preserve nextBlockId even with zero live blocks");
        assert.equal(loadedExtOnly.state.nextRunId, 7, "session_ext kstate:constants must preserve nextRunId even with zero live blocks");

        const loadedStaleExt = await store.loadAsync(sidStaleExt) as { state: CompressionState } | null;
        assert.ok(loadedStaleExt, "stale-ext egress session should cold-load");
        assert.equal(loadedStaleExt.state.nextBlockId, 4, "stale session_ext must never pull nextBlockId below replayed block b3");
        assert.equal(loadedStaleExt.state.nextRunId, 3, "stale session_ext must never pull nextRunId below replayed run r2");
    } finally {
        _resetStoreForTest();
        await store.closeQuietly();
        try { (db as { close(): void } | null)?.close(); } catch { /* ignore */ }
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
