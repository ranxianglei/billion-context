/** #9892 (KDD #25): full seven-table interface audit. A fresh egress-plane
 *  database creates only the core + egress group (shadow.ts:467
 *  `legacyTables: false`): content / messages / blocks / dead_refs / refs /
 *  checkpoints / conversations / message_media AND l1_world / orphan_blocks /
 *  state_fields do not exist. Every UnifiedStore interface that reaches those
 *  tables must either:
 *   - READ: return the semantically correct empty value (0 / [] / null /
 *     undefined / false / empty Map) without throwing `no such table`, while
 *     real core/egress data keeps answering from its own tables;
 *   - WRITE: fail loudly — a clear error or an explicit `{ ok: false, reason }`
 *     refusal, never a fake success.
 *  The legacy (full-DDL) store keeps its real behavior in both directions.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
delete process.env.BILI_TEST_FORCE_FULL_DDL;
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnifiedStore, sha256Hex, type IngestSessionInput } from "../src/storage/store.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";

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

const core = (id: string, role: "user" | "assistant", text: string, wireIndex: number) =>
    ({ id, role, content: [{ type: "text", text }], wireIndex, contentType: "text" }) as never;

function ensureIdentity(store: UnifiedStore, sid: string): void {
    store.ensureEgressIdentity({
        sessionId: sid,
        parentSessionId: null,
        protocol: "openai",
        label: "cli",
        title: "seven-table title",
        hostTitle: null,
        namespace: "proxy",
        origin: null,
        createdAt: 1_000,
        updatedAt: 1_000,
        metaJson: "{}",
        metadataJson: JSON.stringify({ egressAuthority: true }),
    });
}

test("#9892 all: seven-table store — every legacy reader returns its empty value, none throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-9892all-read-"));
    let store: UnifiedStore | undefined;
    try {
        store = UnifiedStore.open(join(dir, "index.db"), undefined, { legacyTables: false });
        assert.equal(store.hasLegacyTables(), false, "fresh legacyTables:false store has no legacy group");
        const sid = "eg7-all";
        assert.equal(store.ingestSession(fixture(sid)), true, "core-only ingest lands the sessions row");

        assert.deepEqual(store.contentZeroRefReport(), { rows: 0, bytesTotal: 0 });
        assert.deepEqual(store.allMessageIds(sid), []);
        assert.equal(store.contentRefCountOfBody("text0"), 0);
        assert.equal(store.mediaRefCount("no-such-media"), 0);
        assert.equal(store.getCheckpoint("cp1"), undefined);
        assert.equal(store.lookupConversation("proxy", sid), null);
        assert.deepEqual(store.getBlockContents(sid, { limit: 10 }), []);
        assert.equal(store.liveRowCount(sid), 0);
        assert.equal(store.seqByRaw(sid).size, 0);
        assert.deepEqual(store.uncoveredRows(sid, []), []);
        assert.deepEqual(store.getMessages(sid), []);
        assert.deepEqual(store.messageIdRows(sid), []);
        assert.deepEqual(store.listCheckpoints(sid), []);
        assert.deepEqual(store.getBlocks(sid), []);
        assert.equal(store.getStateFields(sid), null);
        assert.equal(store.getOrphanViews(sid), null);

        assert.deepEqual(store.snapMsgIdLiveIds(sid), []);
        assert.equal(store.snapConvBound(sid), false);
        assert.equal(store.snapSidOfRaw("raw-1"), null);
        assert.equal(store.snapR3Latched(sid), false);
        assert.deepEqual(store.snapR3LatchedList(), []);
        assert.equal(store.snapR3LatchClear("raw-1"), null);
        assert.deepEqual(store.snapPinLiveIds(sid), []);
        store.snapR3Latch(sid);
        store.snapStage0Reset(sid);
        const stage0 = store.snapStage0(sid, ["m1", "m2"]);
        assert.equal(stage0.decision.mode, "anchor", "no persisted ledger on a seven-table store");
        assert.deepEqual(stage0.decision.newIdPos.map((p) => p.id), ["m1", "m2"]);
    } finally {
        store?.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("#9892 all: seven-table store — write interfaces fail loudly, never report fake success", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-9892all-write-"));
    let store: UnifiedStore | undefined;
    try {
        store = UnifiedStore.open(join(dir, "index.db"), undefined, { legacyTables: false });
        const sid = "eg7-write";
        assert.equal(store.ingestSession(fixture(sid)), true);
        const archiveDir = join(dir, "archive");

        assert.throws(
            () => store!.insertCheckpoint({
                cpId: "cp1",
                sessionId: sid,
                seqAt: 0,
                blockSetHash: "h",
                kind: "manual",
                label: null,
                pinned: false,
                createdAt: 1,
                stateJson: "{}",
            }),
            /\[#9892\] insertCheckpoint/,
            "insertCheckpoint throws a clear error instead of a raw no-such-table",
        );
        assert.throws(() => store!.checkpointState("cp1"), /\[#9892\] checkpointState/);
        assert.throws(() => store!.deleteCheckpoint("cp1"), /\[#9892\] deleteCheckpoint/);
        assert.throws(() => store!.reapBlocks(sid, new Set(["b0"]), new Map()), /\[#9892\] reapBlocks/);

        const archived = store.archiveSession(sid, { archiveDir });
        assert.equal(archived.ok, false);
        assert.match(String(archived.reason), /seven-table/);
        const restored = store.restoreArchived(sid, { archiveDir });
        assert.equal(restored.ok, false);
        assert.match(String(restored.reason), /seven-table/);
        const blockArchived = store.archiveBlock(sid, "b0", { archiveDir });
        assert.equal(blockArchived.ok, false);
        assert.match(String(blockArchived.reason), /seven-table/);
        const blockRestored = store.restoreBlock(sid, "b0", { archiveDir });
        assert.equal(blockRestored.ok, false);
        assert.match(String(blockRestored.reason), /seven-table/);
        assert.equal(store.getSessionRow(sid)?.status, "active", "a refused archive leaves the session untouched");
    } finally {
        store?.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("#9892 all: seven-table store — real core/egress data is preserved alongside empty legacy reads", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-9892all-real-"));
    let store: UnifiedStore | undefined;
    try {
        store = UnifiedStore.open(join(dir, "index.db"), undefined, { legacyTables: false });
        const sid = "eg7-real";
        ensureIdentity(store, sid);
        recordEgressTurn(planEgressTurn({
            store,
            sessionId: sid,
            prev: undefined,
            conversation: [core("u0", "user", "hello", 0), core("a0", "assistant", "hi", 1)],
            systemText: "sys",
            nowMs: 2_000,
        }));

        assert.deepEqual(
            store.counts(),
            { sessions: 1, messages: 0, refs: 0, blocks: 0, dead_refs: 0, content: 0, checkpoints: 0 },
            "counts reads the real core sessions row and zeros only the missing legacy group",
        );
        const row = store.webSummaryRows().find((r) => r.sessionId === sid);
        assert.ok(row, "webSummaryRows lists the egress session");
        assert.ok((row!.egressRecords ?? 0) > 0, "egressRecords counts the real egress_state rows");
        assert.ok(store.sessionSummaries().some((s) => s.sessionId === sid), "sessionSummaries keeps the core row");
        assert.ok(store.snapPinLiveIds(sid).length > 0, "the egress state view is the pin ledger");
        assert.deepEqual(store.getMessages(sid), [], "no legacy projection rows to read");
        assert.deepEqual(store.uncoveredRows(sid, []), []);
        const stats = store.sessionStorageStats(sid);
        assert.ok(stats, "sessionStorageStats answers for the session");
        assert.ok(stats!.rows.egressState > 0, "real egress rows are counted");
        assert.equal(stats!.rows.messages, 0, "missing legacy rows count 0");
        assert.equal(stats!.rows.checkpoints, 0);
    } finally {
        store?.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("#9892 all: legacy full-DDL store — guarded readers and writers keep their real behavior", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-9892all-legacy-"));
    let store: UnifiedStore | undefined;
    try {
        store = UnifiedStore.open(join(dir, "index.db"), undefined, { legacyTables: true });
        assert.equal(store.hasLegacyTables(), true);
        const sid = "legacy-all";
        assert.equal(store.ingestSession(fixture(sid)), true);
        const archiveDir = join(dir, "archive");

        store.insertCheckpoint({
            cpId: "cp1",
            sessionId: sid,
            seqAt: 2,
            blockSetHash: "h1",
            kind: "manual",
            label: "first",
            pinned: false,
            createdAt: 20,
            stateJson: JSON.stringify({ state: "cp1" }),
        });
        assert.equal(store.listCheckpoints(sid).length, 1);
        assert.equal(store.getCheckpoint("cp1")?.cp_id, "cp1");
        assert.equal((JSON.parse(store.checkpointState("cp1").stateJson) as { state: string }).state, "cp1");

        assert.equal(store.liveRowCount(sid), 3);
        assert.equal(store.seqByRaw(sid).size, 3);
        assert.equal(store.uncoveredRows(sid, []).length, 3);
        assert.equal(store.allMessageIds(sid).length, 3);
        assert.equal(store.getBlockContents(sid, { limit: 10 }).length, 3);
        assert.equal(store.lookupConversation("proxy", sid), sid);
        assert.ok(store.contentRefCountOfBody("text0") > 0, "real content rows are readable");
        assert.equal(store.mediaRefCount("no-such-media"), 0);
        assert.equal(store.contentZeroRefReport().rows, 0);

        assert.equal(store.snapConvBound(sid), false, "a proxy self-claim is not a host binding");
        assert.equal(store.snapSidOfRaw(sid), sid);
        assert.equal(store.snapMsgIdLiveIds(sid).length, 3);
        assert.equal(store.snapR3Latched(sid), false);
        assert.equal(store.snapMsgIdLiveIds("other").length, 0);

        store.reapBlocks(sid, new Set(["b0"]), new Map());
        assert.equal(store.getBlocks(sid).length, 2, "reapBlocks drops the legacy block row");
        assert.equal(store.allMessageIds(sid).length, 3, "messages are not touched by a block reap");

        const blockArchived = store.archiveBlock(sid, "b2", { archiveDir });
        assert.equal(blockArchived.ok, true);
        assert.equal(store.getBlocks(sid).length, 1);
        const blockRestored = store.restoreBlock(sid, "b2", { archiveDir });
        assert.equal(blockRestored.ok, true);
        assert.equal(store.getBlocks(sid).length, 2);

        assert.equal(store.deleteCheckpoint("cp1"), true);
        assert.equal(store.getCheckpoint("cp1"), undefined);

        const archived = store.archiveSession(sid, { archiveDir });
        assert.equal(archived.ok, true);
        assert.equal(store.getSessionRow(sid)?.status, "archived");
        const restored = store.restoreArchived(sid, { archiveDir });
        assert.equal(restored.ok, true);
        assert.equal(store.getSessionRow(sid)?.status, "active");
        assert.equal(store.liveRowCount(sid), 3);
    } finally {
        store?.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
