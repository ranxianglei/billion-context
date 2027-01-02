/** #9892 (KDD #25 read side): a fresh egress-plane database creates only the
 *  core + egress group (shadow.ts:467 `legacyTables: false`, 7-table shape) —
 *  the legacy projection tables (messages/blocks/refs/content/conversations/
 *  checkpoints) do not exist. Eight UnifiedStore read methods used to query
 *  them unconditionally and threw `no such table: ...` (e.g. /__bili/replicas
 *  → admin.ts:1439 → persist.listReplicas → shadow.listCheckpointsAsync →
 *  store.listCheckpoints → 500). Each now returns the same-shaped empty value
 *  when the legacy group is absent, while a legacy (full-DDL) store keeps
 *  returning the real rows.
 */
process.env.BILI_PERSIST_ZSTD = "0";
delete process.env.BILI_TEST_FORCE_FULL_DDL;
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnifiedStore, sha256Hex, type IngestSessionInput } from "../src/storage/store.ts";

function fixture(sessionId: string): IngestSessionInput {
    return {
        session: {
            sessionId,
            protocol: "openai",
            label: "legacy-label",
            title: "legacy-title",
            hostTitle: null,
            namespace: "proxy",
            origin: null,
            status: "active",
            createdAt: 1,
            updatedAt: 7,
            nextBlockId: 4,
            nextRunId: 1,
            metaJson: "{}",
            statsJson: JSON.stringify({ requests: 1, contextTokens: 123 }),
            metadataJson: "{}",
            kstateJson: "{}",
            tailJson: "{}",
        },
        messages: [0, 1, 2].map((seq) => ({
            seq,
            msgId: `m${seq}`,
            ref: null,
            refNum: null,
            role: "user",
            kind: "message",
            content: JSON.stringify({ id: `m${seq}`, role: "user", text: `text${seq}` }),
        })),
        blocks: [0, 1, 2].map((ord) => {
            const summary = JSON.stringify({ text: `full${ord}`, count: 1 });
            const one = JSON.stringify({ text: `one${ord}`, count: 1 });
            return {
                blockId: `b${ord}`,
                ord,
                startSeq: ord,
                endSeq: ord,
                startRef: null,
                endRef: null,
                tier: 0,
                summary,
                one,
                summaryHash: sha256Hex(summary),
                oneHash: sha256Hex(one),
                supersedesBlockId: null,
                active: ord !== 1,
                createdAt: 10 + ord,
                coveredHash: "[]",
                payloadJson: JSON.stringify({ blockId: `b${ord}` }),
            };
        }),
        refs: [
            { ord: 0, rawId: "a", ref: "m00001", refNum: 1 },
            { ord: 1, rawId: "b", ref: "m00001", refNum: 1 },
            { ord: 2, rawId: "c", ref: "BLOCKED", refNum: null },
        ],
        deadRefs: [{ ord: 0, ref: "m00009", refNum: 9, recordedAt: 5 }],
        orphansJson: null,
    };
}

test("#9892: seven-table store — all eight legacy readers return empty values, none throw", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-9892-eg7-"));
    let store: UnifiedStore | undefined;
    try {
        store = UnifiedStore.open(join(dir, "index.db"), undefined, { legacyTables: false });
        assert.equal(store.hasLegacyTables(), false, "fresh legacyTables:false store has no legacy group");
        assert.deepEqual(
            store.counts(),
            { sessions: 0, messages: 0, refs: 0, blocks: 0, dead_refs: 0, content: 0, checkpoints: 0 },
            "empty seven-table store counts zero rows in every key, including the core sessions table",
        );
        // Core-only ingest lands the sessions row (KDD #25 write side) — the guarded
        // readers must still answer the empty shape, never throw, never see legacy rows.
        assert.equal(store.ingestSession(fixture("eg7-session")), true);

        assert.deepEqual(store.listCheckpoints(), [], "listCheckpoints() is an empty list");
        assert.deepEqual(store.listCheckpoints("eg7-session"), [], "listCheckpoints(session) is an empty list");
        assert.equal(store.getLoadHeader("eg7-session"), null, "getLoadHeader is null on the missing legacy projection");
        assert.equal(store.activeBlockCount("eg7-session"), 0, "activeBlockCount is 0, not throw/null");
        assert.deepEqual(store.sessionSummaries(), [
            {
                sessionId: "eg7-session",
                title: "legacy-title",
                label: "legacy-label",
                protocol: "openai",
                origin: undefined,
                namespace: "proxy",
                blocks: 0,
                latestBlockAt: undefined,
                contextTokens: 123,
                status: "active",
                updatedAt: 7,
                hostTitle: undefined,
                firstTopic: undefined,
                firstSummary: undefined,
            },
        ], "sessionSummaries still lists core sessions rows with block fields empty");
        assert.deepEqual(
            store.counts(),
            { sessions: 1, messages: 0, refs: 0, blocks: 0, dead_refs: 0, content: 0, checkpoints: 0 },
            "counts reads the core sessions row and zeros only the missing legacy group",
        );
        assert.deepEqual(
            store.contentDedupReport(),
            { rows: 0, bytesTotal: 0, refcounted: 0 },
            "contentDedupReport is the zero report",
        );
        assert.deepEqual(store.listConversationBindings(), [], "listConversationBindings is an empty list");
        assert.deepEqual(store.listConversationBindings("proxy"), [], "listConversationBindings(ns) is an empty list");
        assert.deepEqual(store.messageIdRows("eg7-session"), [], "messageIdRows is an empty list");
        assert.equal(store.ingestSession(fixture("eg7-session-2")), true);
        assert.deepEqual(
            store.counts(),
            { sessions: 2, messages: 0, refs: 0, blocks: 0, dead_refs: 0, content: 0, checkpoints: 0 },
            "counts().sessions tracks the real core row count without touching legacy tables",
        );
    } finally {
        store?.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("#9892: legacy store — all eight readers still return the real data", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-9892-legacy-"));
    let store: UnifiedStore | undefined;
    try {
        store = UnifiedStore.open(join(dir, "index.db"), undefined, { legacyTables: true });
        assert.equal(store.hasLegacyTables(), true);
        const sid = "legacy-session";
        assert.equal(store.ingestSession(fixture(sid)), true);
        store.insertCheckpoint({
            cpId: "cp1",
            sessionId: sid,
            seqAt: 2,
            blockSetHash: "hash1",
            kind: "manual",
            label: "first",
            pinned: false,
            createdAt: 20,
            stateJson: JSON.stringify({ state: "cp1" }),
        });

        const cps = store.listCheckpoints();
        assert.equal(cps.length, 1);
        assert.equal(cps[0]!.cp_id, "cp1");
        assert.equal(store.listCheckpoints(sid).length, 1);
        assert.deepEqual(store.listCheckpoints("other"), []);

        assert.deepEqual(
            store.getLoadHeader(sid),
            { requests: 1, nextBlockId: 4, activeBlockCount: 2, mappedRefCount: 1 },
        );
        assert.equal(store.activeBlockCount(sid), 2);

        const summaries = store.sessionSummaries();
        assert.equal(summaries.length, 1);
        assert.equal(summaries[0]!.sessionId, sid);
        assert.equal(summaries[0]!.title, "legacy-title");
        assert.equal(summaries[0]!.blocks, 3);
        assert.equal(summaries[0]!.latestBlockAt, 12);
        assert.equal(summaries[0]!.contextTokens, 123);

        assert.deepEqual(store.counts(), {
            sessions: 1,
            messages: 3,
            refs: 3,
            blocks: 3,
            dead_refs: 1,
            content: 10,
            checkpoints: 1,
        });
        const dedup = store.contentDedupReport();
        assert.equal(dedup.rows, 10);
        assert.ok(dedup.bytesTotal > 0);
        assert.ok(dedup.refcounted > 0);

        assert.deepEqual(store.listConversationBindings(), [
            { namespace: "proxy", conversationId: sid, sessionId: sid, claimedAt: 7 },
        ]);
        assert.deepEqual(store.listConversationBindings("proxy"), [
            { namespace: "proxy", conversationId: sid, sessionId: sid, claimedAt: 7 },
        ]);
        assert.deepEqual(store.listConversationBindings("other"), []);

        const ids = store.messageIdRows(sid);
        assert.deepEqual(ids.map((r) => [r.seq, r.msgId]), [[0, "m0"], [1, "m1"], [2, "m2"]]);
        assert.ok(ids.every((r) => typeof r.ts === "number"));
    } finally {
        store?.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
