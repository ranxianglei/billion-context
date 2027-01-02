/**
 * #10005: cold-boot `reconcileDerivedLineage` must not adopt a parent's active
 * fold block into an independent egress derived child just because the child's
 * per-session r<rid> raw ids collide with the parent's effective ids.
 *
 * Egress rid space is per-session (#1333): only a child whose egress ledger
 * was forked from the parent carries the parent's block ledger and may adopt.
 * Both directions are asserted (egress-on independent child skips, egress-on
 * forked child adopts, off-plane h_ raw ids keep adopting).
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CompressionBlock } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-10005-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { createSession, getSession, _resetSessionsForTest } from "../src/session.ts";
import { reconcileDerivedLineage } from "../src/fork-adoption.ts";
import type { Session } from "../src/session.ts";

function block(id: string, eff: string[], summary = "parent summary"): CompressionBlock {
    return {
        blockId: id,
        runId: "run-1",
        tier: 1,
        topic: "topic",
        summary,
        directMessageIds: [...eff],
        effectiveMessageIds: [...eff],
        directBlockIds: [],
        compressedTokens: 10,
        createdAt: 100,
        survivedCount: 0,
        generation: "young",
        active: true,
    };
}

function blockContent(summary: string): { one: null; full: { text: string; count: number } } {
    return { one: null, full: { text: summary, count: 2 } };
}

function blockSnapshot(b: CompressionBlock) {
    return {
        tier: b.tier,
        coveredRanges: [{ start: 2, end: 4 }],
        supersedesBlockId: null,
        active: true,
        reaped: false,
        one: null,
        full: JSON.stringify({ text: b.summary, count: 2 }),
        summaryText: b.summary,
        runId: b.runId,
        effectiveMessageIds: [...b.effectiveMessageIds],
        directMessageIds: [...b.directMessageIds],
        directBlockIds: [...b.directBlockIds],
        compressedTokens: b.compressedTokens,
        createdAt: b.createdAt,
        survivedCount: b.survivedCount,
        generation: 1,
        expanded: false,
        block: b,
    };
}

function sysOp() {
    return { type: "I" as const, msgid: "egress-system", rid: 0, after: null, tokens: 1, typeTag: "system", bytes: "sys", direction: "req" as const };
}

function msgOp(rid: number, after: number) {
    return { type: "I" as const, msgid: `m${rid}`, rid, after, tokens: 2, typeTag: "text", bytes: `body-${rid}`, direction: "req" as const };
}

function withRefs(session: Session, ids: string[]): void {
    ids.forEach((raw, i) => {
        const n = /^r\d+$/.test(raw) ? Number(raw.slice(1)) : i + 1;
        const ref = `m${String(n).padStart(5, "0")}`;
        session.state.messageRefs.byRaw[raw] = ref;
        session.state.messageRefs.byRef[ref] = raw;
    });
}

async function withStore(fn: (store: SessionStore) => Promise<void>): Promise<void> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-10005-"));
    const store = new SessionStore({ dir: dir + "/sessions", enabled: true, debounceMs: 60000 });
    try {
        assert.ok(await store.waitForReplicas(5000), "unified store ready");
        _setStoreForTest(store);
        _resetSessionsForTest();
        await fn(store);
    } finally {
        store.closeQuietly();
        _resetSessionsForTest();
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* ignore */ }
    }
}

async function seedParent(store: SessionStore, parentId: string, b: CompressionBlock, withEgressLedger: boolean): Promise<void> {
    const parent = getSession(parentId);
    if (withEgressLedger) parent.metadata["egressAuthority"] = true;
    parent.state.blocks.push(b);
    parent.state.nextBlockId = 2;
    parent.blockContents.set(b.blockId, blockContent(b.summary));
    withRefs(parent, b.effectiveMessageIds);
    if (withEgressLedger) {
        const ustore = store.egressOpLogStore();
        assert.ok(ustore, "egress op-log store reachable");
        ustore.egressAppendTurn(parentId, [sysOp(), msgOp(1, 0), msgOp(2, 1), msgOp(4, 2)], 0, 1000);
        ustore.egressBlockAppendOps(parentId, [{ type: "I", blockId: b.blockId, snapshot: blockSnapshot(b) }], null, 1100);
    }
}

async function seedChild(store: SessionStore, childId: string, parentId: string, ids: string[], egress: boolean): Promise<Session> {
    const child = createSession(childId);
    if (egress) child.metadata["egressAuthority"] = true;
    child.metadata["derivedFromSessionId"] = parentId;
    withRefs(child, ids);
    return child;
}

test("#10005 egress-on independent derived child does NOT adopt parent block (r2/r4 collision)", async () => {
    await withStore(async (store) => {
        const b = block("b1", ["r2", "r4"]);
        await seedParent(store, "sess-parent", b, true);
        const child = await seedChild(store, "sess-child", "sess-parent", ["r2", "r4"], true);
        const logs: string[] = [];
        const adopted = await reconcileDerivedLineage([child], {
            log: (level, msg) => logs.push(`${level}:${msg}`),
            adoptionEnabled: true,
        });
        assert.equal(adopted, 0, "independent child must not adopt");
        assert.equal(child.state.blocks.length, 0, "child keeps zero blocks");
        assert.equal(child.blockContents.size, 0, "child blockContents stays empty");
        assert.notEqual(child.metadata["derivedBlocksAdopted"], true, "marker stays unset for retry");
        assert.ok(logs.some((l) => l.includes("skipping (#10005)")), `expected skip log, got ${JSON.stringify(logs)}`);
    });
});

test("#10005 egress-on child with forked ledger DOES adopt parent block", async () => {
    await withStore(async (store) => {
        const b = block("b1", ["r2", "r4"]);
        await seedParent(store, "sess-parent", b, true);
        const ustore = store.egressOpLogStore();
        assert.ok(ustore, "egress op-log store reachable");
        assert.equal(ustore.egressForkAtOpSeqSession("sess-parent", "sess-child", null), true, "parent ledger forked to child");
        const child = await seedChild(store, "sess-child", "sess-parent", ["r2", "r4"], true);
        const adopted = await reconcileDerivedLineage([child], { log: () => { /* quiet */ }, adoptionEnabled: true });
        assert.equal(adopted, 1, "forked child adopts the inherited block");
        assert.deepEqual(child.state.blocks.map((x) => x.blockId), ["b1"]);
        assert.equal(child.blockContents.size, 1, "block content copied");
        assert.equal(child.metadata["derivedBlocksAdopted"], true, "marker set after adoption");
    });
});

test("#10005 cold-loaded derived child restores lineage and still skips independent egress parent block", async () => {
    await withStore(async (store) => {
        const b = block("b1", ["r2", "r4"]);
        await seedParent(store, "sess-parent", b, true);
        const ustore = store.egressOpLogStore();
        assert.ok(ustore, "egress op-log store reachable");
        ustore.ensureEgressIdentity({
            sessionId: "sess-cold",
            parentSessionId: null,
            protocol: "openai",
            label: "cold",
            title: "cold title",
            hostTitle: null,
            namespace: "proxy",
            origin: null,
            createdAt: 1,
            updatedAt: 1,
            metaJson: "{}",
            metadataJson: JSON.stringify({ egressAuthority: true, derivedFromSessionId: "sess-parent" }),
        });
        _resetSessionsForTest();
        const cold = await store.loadAsync("sess-cold");
        assert.ok(cold, "cold child loads from the unified store");
        assert.equal(cold.metadata["derivedFromSessionId"], "sess-parent", "lineage link restored on cold load");
        const parent = getSession("sess-parent");
        parent.metadata["egressAuthority"] = true;
        parent.state.blocks.push(b);
        parent.state.nextBlockId = 2;
        parent.blockContents.set(b.blockId, blockContent(b.summary));
        withRefs(parent, b.effectiveMessageIds);
        withRefs(cold, ["r2", "r4"]);
        const adopted = await reconcileDerivedLineage([cold], { log: () => { /* quiet */ }, adoptionEnabled: true });
        assert.equal(adopted, 0, "cold-loaded independent child still skips");
        assert.equal(cold.state.blocks.length, 0);
    });
});

test("#10005 off-plane h_ raw ids keep boot adoption (both directions)", async () => {
    const prev = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    try {
        await withStore(async (store) => {
            const b = block("b1", ["h_aaa", "h_bbb"]);
            await seedParent(store, "sess-parent", b, false);
            const child = await seedChild(store, "sess-child", "sess-parent", ["h_aaa", "h_bbb"], false);
            const adopted = await reconcileDerivedLineage([child], { log: () => { /* quiet */ }, adoptionEnabled: true });
            assert.equal(adopted, 1, "off-plane adoption unchanged");
            assert.deepEqual(child.state.blocks.map((x) => x.blockId), ["b1"]);
        });
    } finally {
        if (prev === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prev;
    }
});

test.after(() => {
    try { fs.rmSync(hermetic, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* ignore */ }
});
