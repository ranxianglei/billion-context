/**
 * A tail pointer addresses a WIRE SLOT; repeated slots may share one row.
 *
 * `planIngest` interns by (msg_id, content identity) and the store keeps one
 * `messages` row per (msg_id, content_hash), so two byte-identical entries in
 * one client tail share a single row — while `tailSeqs` still carries one
 * pointer per wire slot, and the reader restores both the multiplicity and the
 * shared object identity.
 *
 * `planIngestDelta` walks the appended region on the wire and emits one row
 * per slot; it cannot know which identities already have stored rows. The
 * store's strictly-append guard is what reconciles the two: a delta whose
 * message already exists — or whose OWN messages contain the same identity
 * twice — is refused, and the caller reruns the exact full path.
 *
 * The intra-plan case used to slip through. Two byte-identical messages that
 * are both NEW in one save produce two plan rows with the same
 * (msg_id, identity) but different placeholder seqs: no stored row exists, so
 * the guard admitted the delta, UNIQUE(session_id, msg_id, content_hash)
 * silently dropped the second insert, and the `tailSeqs` slot allocated for it
 * pointed at nothing. The read view lost that entry and the sampled digest
 * reported `lastMessages` drift, which latches the session onto the
 * O(history) full ingest (#4182/#5677).
 *
 * These tests pin the guard from the outside (two identical new entries in one
 * save keep the delta off for exactly that save, no drift, every slot served)
 * and from the inside (the plan still emits one row per slot; the full path
 * collapses them onto one row while keeping both pointers).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { UnifiedStore } from "../src/storage/store.ts";
import { UnifiedShadow } from "../src/storage/shadow.ts";
import { planIngest, planIngestDelta, loadLegacyView } from "../src/storage/ingest.ts";
import type { LegacySessionLike } from "../src/storage/ingest.ts";
import type { CompressionBlock, CoreMessage } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
// Same hermeticity pin as the other storage suites: a developer machine with
// storage.unified in its real config must not leak a tier into these tests.
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-duptail-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

interface StatsView {
    ingests: number;
    deltaIngests: number;
    verifySamples: number;
    verifyDrift: number;
}

function stats(shadow: UnifiedShadow): StatsView {
    return (shadow as unknown as { stats: StatsView }).stats;
}

const BLOCKS: CompressionBlock[] = [{
    blockId: "b1",
    runId: "r1",
    tier: 1,
    summary: "summary one",
    directMessageIds: [],
    effectiveMessageIds: [],
    directBlockIds: [],
    compressedTokens: 10,
    createdAt: 1_000,
    survivedCount: 0,
    generation: "young",
    active: true,
} as CompressionBlock];

function record(id: string, requests: number, lastMessages: CoreMessage[]): LegacySessionLike {
    return {
        id,
        createdAt: 1_000,
        lastSeen: 2_000,
        meta: { protocol: "openai" },
        stats: { requests },
        metadata: {},
        state: {
            blocks: BLOCKS,
            nextBlockId: 2,
            nextRunId: 1,
            messageRefs: { byRaw: {}, byRef: {} },
        },
        blockContents: new Map([["b1", { one: null, full: { text: "summary one", count: 1 } }]]),
        lastMessages,
        lastMessagesFolded: undefined,
        pluginSnapshot: undefined,
        contentStore: undefined,
    } as unknown as LegacySessionLike;
}

function msg(i: number): CoreMessage {
    return { id: `h_msg${i}`, role: i % 2 === 0 ? "user" : "assistant", contentType: "text", text: `hello ${i}` } as CoreMessage;
}

function tmpdir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("two new byte-identical entries in one save fall back to full and stay drift-free", () => {
    const dir = tmpdir("bili-duptail-live-");
    try {
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        const shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "shadow" }, (r) => r as LegacySessionLike)!;
        try {
            const tail = Array.from({ length: 4 }, (_, i) => msg(i));
            shadow.record(record("dup-live", 1, tail), { lastMessages: tail });

            // Ingest 21 carries the same message twice. Both slots are NEW to
            // the store, so the stored-row probe cannot catch the second one:
            // only the intra-plan duplicate check can. The sample lands on
            // this save (samples land on ingests 1, 21, 41).
            let deltaBeforeRepeat = 0;
            let deltaAfterRepeat = 0;
            for (let turn = 0; turn < 40; turn++) {
                if (turn === 19) {
                    deltaBeforeRepeat = stats(shadow).deltaIngests;
                    tail.push(msg(900), msg(900));
                } else {
                    tail.push(msg(10 + turn));
                }
                shadow.record(record("dup-live", 2 + turn, tail), {
                    lastMessages: tail,
                });
                if (turn === 19) deltaAfterRepeat = stats(shadow).deltaIngests;
            }

            assert.equal(deltaAfterRepeat, deltaBeforeRepeat, "the duplicate save must be refused, not half-applied");
            assert.equal(stats(shadow).verifyDrift, 0, "no sampled drift after the repeat");
            assert.ok(stats(shadow).deltaIngests >= 30, `delta resumes afterwards (${stats(shadow).deltaIngests} delta / ${stats(shadow).ingests} ingests)`);
            // Both wire slots are served, from one row.
            const row = store.getSessionRow("dup-live");
            assert.ok(row, "session row exists");
            const served = loadLegacyView({
                session: row!,
                messages: store.getMessages("dup-live"),
                blocks: store.getBlocks("dup-live"),
                deadRefs: store.getDeadRefs("dup-live"),
                refs: store.getRefs("dup-live"),
            }).lastMessages ?? [];
            assert.equal(served.length, tail.length, "every tail slot is served");
            assert.equal(served.filter((m) => m.id === "h_msg900").length, 2, "both repeated slots are served");
            assert.equal(store.getMessages("dup-live").filter((m) => m.msgId === "h_msg900").length, 1, "one row backs both slots");
        } finally {
            shadow.close();
            store.close();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("the store refuses an intra-plan duplicate; the full path collapses it onto one row", () => {
    const [m0, m1, m2, m3] = [msg(0), msg(1), msg(2), msg(3)];
    const prefix = record("dup-guard", 1, [m0, m1, m2]);
    const tail = [m0, m1, m2, m3, { ...m3 }];
    const withTail = record("dup-guard", 2, tail);
    const boundaryHash = planIngest(prefix).messages.find((entry) => entry.msgId === "h_msg2")!.contentHash ?? "";
    const boundary = { msgId: "h_msg2", contentHash: boundaryHash, trustedTailSeqs: [0, 1, 2] };

    const planned = planIngestDelta(withTail, 2, boundary.trustedTailSeqs, { msgId: boundary.msgId, contentHash: boundaryHash }, true, { msgId: "h_msg0" });
    assert.ok(planned, "the planner accepts the shape — it works on the wire, not on rows");
    assert.equal(planned!.messages.length, 2, "one plan row per appended wire slot");
    assert.deepEqual(planned!.tailSeqs, [0, 1, 2, 3, 4], "one placeholder pointer per slot");

    const dir = tmpdir("bili-duptail-guard-");
    try {
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        try {
            assert.equal(store.ingestSession(planIngest(prefix)), true, "seed the trusted prefix");
            const accepted = store.ingestSession(planned!, {
                trustedSeq: 2,
                boundaryMsgId: boundary.msgId,
                boundaryHash,
                trustedTailSeqs: boundary.trustedTailSeqs,
            });
            assert.equal(accepted, false, "a delta whose own messages share one identity must be refused");

            assert.equal(store.ingestSession(planIngest(withTail)), true, "the full path applies");
            const wm = store.ingestWatermark("dup-guard");
            assert.deepEqual(wm?.tailSeqs, [0, 1, 2, 3, 3], "both slots point at the single new row");
            assert.equal(store.getMessages("dup-guard").length, 4, "four rows for five wire slots");
        } finally {
            store.close();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
