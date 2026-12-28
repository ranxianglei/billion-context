/**
 * #9414 regression: a fold that BIRTHS blocks must RETIRE the ledger rows it
 * covers (a D batch). The block plane and the message plane ride the same
 * write, but D-retirements come ONLY from the delta's declared deletedIds (#9570: absence no longer retires).
 * When the compress tool's fold input diverges from the ledger's normed rid
 * flow (e.g. it folds the raw plugin window's content-hash ids), the new
 * blocks' coverage matches no flow row, the delta is empty, and the fold would
 * write blocks while leaving the folded originals alive — the #9414 corruption
 * (fold-delete convention broken). The booking-side guard now rejects that
 * loudly instead of silently writing orphaned blocks.
 *
 * Mirrors the #9332 cold-restart harness (gate OFF — a synthetic session only
 * reloads through the production write path with the gate off) for the positive
 * control, and exercises the guard directly for the rejection case.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_CONFIG_FILE = "/nonexistent-hermetic-9414.json";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CoreMessage } from "acp-kernel";
import { createCore, createInitialState, defaultConfig, assignRefs, emptyRefMap } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, recordEgressFoldDelta, EgressInvariantFaultError, EgressIdentityFaultError } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { buildEgressBlockSnapshots } from "../src/storage/egress-block.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { egressTruncationRids, reasoningBlankRidsFromRefs } from "../src/server/egress-lane-io.ts";

setRegistryForTest({});

const T_KERNEL = (i: number) => 1_700_000_000_000 + i * 1_000;
function msg(i: number, role: "user" | "assistant"): CoreMessage {
    return { id: `r${i}`, role, text: `message ${i} ` + "A".repeat(400), ts: T_KERNEL(i) } as unknown as CoreMessage;
}
function makeSession(sid: string) {
    return {
        id: sid,
        meta: { protocol: "anthropic" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0 },
        metadata: { egressAuthority: true } as Record<string, unknown>,
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
    };
}
function persistable(session: ReturnType<typeof makeSession>, messages: CoreMessage[]): never {
    return { ...session, lastMessages: messages as never, lastMessagesFolded: false, pluginSnapshot: undefined } as never;
}
function hermeticConfig() {
    const config = defaultConfig(128000, {
        preserveRecentMessages: 5,
        preserveRecentTokens: 50,
        compress: { minCompressRange: 1, maxSummaryLength: 20000, minSummaryLength: 10 },
    } as Parameters<typeof defaultConfig>[1]);
    (config as { egressPlaneOn?: boolean }).egressPlaneOn = true;
    return config;
}

/** Build an egress session whose rid flow (r1..r20) is booked in a fresh store.
 *  Returns the store, session (with warm state), and the normed rid foldSrc. */
async function setupRidFlow(sid: string) {
    const dir = mkdtempSync(join(tmpdir(), "bili-9414-"));
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    assert.ok(await store.waitForReplicas(5000), "store ready");
    const kernel = createCore({ timestamps: true });
    const config = hermeticConfig();
    const ustore = () => store.egressOpLogStore()!;

    const msgs = Array.from({ length: 20 }, (_, i) => msg(i + 1, i % 2 ? "assistant" : "user"));
    const session = makeSession(sid);
    session.state.messageRefs = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
    const warm = kernel.processTurn({ messages: msgs, state: session.state, config, tokenCount: 800, tokenCountSource: "usage" });
    session.state = warm.state;
    recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: msgs, systemText: "sys", nowMs: 5_000_000 }));

    const foldSrc = egressOpLogSource(session as never);
    assert.ok(foldSrc && foldSrc.length > 0, "normed rid foldSrc is non-empty");
    return { dir, store, kernel, config, ustore, session, foldSrc };
}

test("#9414 positive control: a fold whose coverage matches the rid flow still emits its D batch (guard silent)", async () => {
    const sid = "sess-9414-positive";
    const { dir, store, kernel, config, ustore, foldSrc } = await setupRidFlow(sid);
    try {
        // A loaded session is not needed here — the positive control folds the
        // normed rid flow directly (the shape the production booking uses when
        // egressOpLogSource is intact). The guard must stay silent and the D
        // batch must land.
        const state = createInitialState();
        const byRaw: Record<string, string> = {};
        const byRef: Record<string, string> = {};
        foldSrc.forEach((m, i) => {
            const ref = `m${String(i + 1).padStart(5, "0")}`;
            byRaw[m.id] = ref;
            byRef[ref] = m.id;
        });
        state.messageRefs = { byRaw, byRef };
        const res = kernel.applyCompression({
            messages: foldSrc as never,
            state,
            config,
            ranges: [
                { startRef: "m00001", endRef: "m00005", summary: "S1 " + "S".repeat(100) },
                { startRef: "m00006", endRef: "m00010", summary: "S2 " + "S".repeat(100) },
                { startRef: "m00011", endRef: "m00015", summary: "S3 " + "S".repeat(100) },
            ],
        });
        assert.ok(res.result.blocksCreated > 0, "fold created blocks");
        const delta = kernel.computeFoldDelta({ messages: foldSrc as never, state: res.state, config, tokenCount: 800, renderTags: "none" });
        assert.ok(delta.deletedIds.length > 0, "coverage matches → prune retires → deletedIds non-empty");

        // Must NOT throw: birthed blocks + a D op → guard silent.
        recordEgressFoldDelta({
            store: ustore(),
            sessionId: sid,
            foldSrc: foldSrc as never,
            deletedIds: delta.deletedIds,
            inserted: delta.inserted,
            updated: delta.updated,
            systemText: "sys",
            nowMs: 6_000_000,
            blockLedger: { state: res.state, blockContents: new Map() },
            truncatedRids: egressTruncationRids(res.state as never),
            reasoningBlankRids: reasoningBlankRidsFromRefs(delta.reasoningBlankRefs ?? []),
        });

        const dbv = openSqliteDatabase(join(dir, "index.db")).db;
        const dRows = dbv.prepare("SELECT op_seq FROM egress_flow WHERE session_id = ? AND row_type = 'D'").all(sid);
        const blocks = dbv.prepare("SELECT block_id FROM egress_block_state WHERE session_id = ?").all(sid);
        assert.ok(dRows.length > 0, "a D batch landed (fold-delete convention intact)");
        assert.ok(blocks.length > 0, "the block plane was written");
    } finally {
        await store.closeQuietly();
    }
});

test("#9414 guard: a fold that births blocks WITHOUT retiring any ledger row is rejected (no orphaned blocks)", async () => {
    const sid = "sess-9414-guard";
    const { dir, store, ustore, foldSrc } = await setupRidFlow(sid);
    try {
        // Simulate the #9414 divergence at the storage seam: the fold's block
        // ledger carries coverage that is NOT in the normed rid flow (the tool
        // folded the raw plugin window's content-hash ids), and the delta is
        // empty (prune matched nothing) — so the delta emits no D, yet the block
        // ledger still births the blocks. The guard must reject this loudly and
        // write nothing.
        const orphanBlock = { blockId: "b9414", effectiveMessageIds: ["h_orphan_1", "h_orphan_2"], directMessageIds: ["h_orphan_1"] };
        const blockLedger = { state: { blocks: [orphanBlock] }, blockContents: new Map() } as never;

        // Capture the flow row count BEFORE the rejected fold so we can prove the
        // guard wrote nothing (the throw happens before appendEgressTurnBatch).
        const dbvBefore = openSqliteDatabase(join(dir, "index.db")).db;
        const flowBefore = (dbvBefore.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(sid) as { n: number }).n;

        assert.throws(
            () =>
                recordEgressFoldDelta({
                    store: ustore(),
                    sessionId: sid,
                    foldSrc: foldSrc as never,
                    deletedIds: [],
                    inserted: [],
                    updated: [],
                    systemText: "sys",
                    nowMs: 6_000_000,
                    blockLedger,
                }),
            (err: unknown) => err instanceof EgressInvariantFaultError && /#9414/.test(err.message),
            "orphaned-coverage fold must be rejected by the #9414 guard (EgressInvariantFaultError)",
        );

        // Nothing was written: no orphaned block, no D, flow byte-for-byte untouched.
        const dbv = openSqliteDatabase(join(dir, "index.db")).db;
        const blocks = dbv.prepare("SELECT block_id FROM egress_block_state WHERE session_id = ?").all(sid);
        assert.equal(blocks.length, 0, "no orphaned block written");
        const flowAfter = (dbv.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(sid) as { n: number }).n;
        assert.equal(flowAfter, flowBefore, "the rejected fold wrote no flow rows (message plane untouched)");
    } finally {
        await store.closeQuietly();
    }
});

test("#9414 guard: a refold whose blocks are all already stored stays silent (guard keys on BIRTHED, not merely 'no D')", async () => {
    const sid = "sess-9414-refold";
    const { dir, store, kernel, config, ustore, foldSrc } = await setupRidFlow(sid);
    try {
        // First fold: coverage matches the rid flow → births blocks AND lands a D
        // batch. After this write those blocks live in the materialized store.
        const state = createInitialState();
        const byRaw: Record<string, string> = {};
        const byRef: Record<string, string> = {};
        foldSrc.forEach((m, i) => {
            const ref = `m${String(i + 1).padStart(5, "0")}`;
            byRaw[m.id] = ref;
            byRef[ref] = m.id;
        });
        state.messageRefs = { byRaw, byRef };
        const res = kernel.applyCompression({
            messages: foldSrc as never,
            state,
            config,
            ranges: [
                { startRef: "m00001", endRef: "m00005", summary: "S1 " + "S".repeat(100) },
                { startRef: "m00006", endRef: "m00010", summary: "S2 " + "S".repeat(100) },
                { startRef: "m00011", endRef: "m00015", summary: "S3 " + "S".repeat(100) },
            ],
        });
        assert.ok(res.result.blocksCreated > 0, "first fold created blocks");
        const delta1 = kernel.computeFoldDelta({ messages: foldSrc as never, state: res.state, config, tokenCount: 800, renderTags: "none" });
        recordEgressFoldDelta({
            store: ustore(), sessionId: sid, foldSrc: foldSrc as never,
            deletedIds: delta1.deletedIds, inserted: delta1.inserted, updated: delta1.updated,
            systemText: "sys", nowMs: 6_000_000,
            blockLedger: { state: res.state, blockContents: new Map() },
            truncatedRids: egressTruncationRids(res.state as never),
            reasoningBlankRids: reasoningBlankRidsFromRefs(delta1.reasoningBlankRefs ?? []),
        });

        // Second fold: the SAME block ledger (every block now already stored →
        // birthed = 0) with an EMPTY delta (no deletedIds/inserted/updated). The
        // guard must stay silent — it keys on BIRTHED blocks, not on "no D". A
        // refold of previously-stored blocks is a U-op, never a birth, so the
        // false-positive class the review flagged (out-of-band / refold folding)
        // cannot trip it.
        assert.doesNotThrow(() => {
            recordEgressFoldDelta({
                store: ustore(), sessionId: sid, foldSrc: foldSrc as never,
                deletedIds: [], inserted: [], updated: [],
                systemText: "sys", nowMs: 7_000_000,
                blockLedger: { state: res.state, blockContents: new Map() },
            });
        }, "refold of stored blocks with an empty delta must not trip the #9414 guard");
    } finally {
        await store.closeQuietly();
    }
});

test("#9414 h_ check: buildEgressBlockSnapshots rejects a block whose coverage carries a content-hash id (the block-write chokepoint)", () => {
    // The block plane and message plane ride the same write. A block's coverage
    // addresses the rid-keyed flow (r<rid>); a kernel content-hash (h_) id in
    // effectiveMessageIds/directMessageIds means the fold ran against the raw
    // plugin window, so the block matches no flow row and would orphan the
    // folded originals. The chokepoint both write paths ride through
    // (computeFoldBlockPlan / ledgerEgressBlocks) must reject it loudly.
    const ledger = {
        state: {
            blocks: [{
                blockId: "b9414h",
                effectiveMessageIds: ["h_0123456789abcdef"],
                directMessageIds: ["h_0123456789abcdef_1"],
            }],
        },
        blockContents: new Map(),
    } as never;
    assert.throws(
        () => buildEgressBlockSnapshots(ledger),
        (err: unknown) => err instanceof EgressIdentityFaultError && /#9414/.test(err.message),
        "h_-coverage block must be rejected at the block-write chokepoint (EgressIdentityFaultError)",
    );
    // A non-hash (rid) coverage is accepted — the check is specifically h_.
    const okLedger = {
        state: {
            blocks: [{ blockId: "b9414ok", effectiveMessageIds: ["r1", "r2"], directMessageIds: ["r1"] }],
        },
        blockContents: new Map(),
    } as never;
    assert.doesNotThrow(() => buildEgressBlockSnapshots(okLedger), "rid coverage is accepted");
});

test("#9414 F1: a STORED h_-coverage block does NOT re-fault — the h_ check is scoped to BIRTHED blocks (already-corrupted sessions stay functional, not bricked)", () => {
    // Review F1 (BLOCK): the h_ check must NOT re-fault a block already in the
    // stored table — a session corrupted by #9414 (an h_-coverage block sitting
    // in egress_block_state) would otherwise 400 on every turn after this
    // deploys, and every restart reloads the corrupt block (no migration ships
    // here). The check is birthed-only (mirrors the birthed-without-D guard):
    // a block present in `prev` is carried forward, never re-checked.
    const ledger = {
        state: {
            blocks: [{
                blockId: "b9414h",
                effectiveMessageIds: ["h_0123456789abcdef"],
                directMessageIds: ["h_0123456789abcdef_1"],
            }],
        },
        blockContents: new Map(),
    } as never;
    const storedSnapshot = {
        tier: 1,
        coveredRanges: [],
        supersedesBlockId: null,
        active: true,
        reaped: false,
        one: null,
        full: "{}",
        effectiveMessageIds: ["h_0123456789abcdef"],
    };
    const prev = new Map<string, typeof storedSnapshot>([["b9414h", storedSnapshot]]) as never;
    assert.doesNotThrow(
        () => buildEgressBlockSnapshots(ledger, prev),
        "a STORED h_-coverage block must NOT re-fault — birthed-only scoping keeps corrupted sessions functional",
    );
    // Sanity: the SAME block IS rejected when it is NOT in prev (birthed).
    assert.throws(
        () => buildEgressBlockSnapshots(ledger),
        (err: unknown) => err instanceof EgressIdentityFaultError && /#9414/.test(err.message),
        "the same h_ block IS rejected when birthed (not in prev)",
    );
});

test("#9414 h_ check end-to-end: a fold whose ledger births an h_-coverage block is rejected and writes nothing (even when the delta retires rows)", async () => {
    const sid = "sess-9414-h-e2e";
    const { dir, store, ustore, foldSrc } = await setupRidFlow(sid);
    try {
        // The delta retires r1/r2 (a D op exists → the birthed-without-D guard
        // stays silent), but the ledger's block coverage is an h_ id. The
        // block-write chokepoint must reject the whole write loudly.
        const hashBlock = {
            blockId: "b9414h",
            effectiveMessageIds: ["h_0123456789abcdef"],
            directMessageIds: ["h_0123456789abcdef_1"],
        };
        const blockLedger = { state: { blocks: [hashBlock] }, blockContents: new Map() } as never;

        const dbvBefore = openSqliteDatabase(join(dir, "index.db")).db;
        const flowBefore = (dbvBefore.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(sid) as { n: number }).n;

        assert.throws(
            () =>
                recordEgressFoldDelta({
                    store: ustore(),
                    sessionId: sid,
                    foldSrc: foldSrc as never,
                    deletedIds: ["r1", "r2"],
                    inserted: [],
                    updated: [],
                    systemText: "sys",
                    nowMs: 6_000_000,
                    blockLedger,
                }),
            (err: unknown) => err instanceof EgressIdentityFaultError && /#9414/.test(err.message),
            "h_-coverage fold must be rejected by the #9414 block-identity check (EgressIdentityFaultError)",
        );

        const dbv = openSqliteDatabase(join(dir, "index.db")).db;
        const blocks = dbv.prepare("SELECT block_id FROM egress_block_state WHERE session_id = ?").all(sid);
        assert.equal(blocks.length, 0, "no h_-coverage block written");
        const flowAfter = (dbv.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(sid) as { n: number }).n;
        assert.equal(flowAfter, flowBefore, "the rejected fold wrote no flow rows");
    } finally {
        await store.closeQuietly();
    }
});
