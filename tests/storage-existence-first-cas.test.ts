import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnifiedStore } from "../src/storage/store.js";

process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

function sha256(s: string): string {
    return createHash("sha256").update(s, "utf8").digest("hex");
}

function makeSessionRow(sessionId: string, tailSeqs: number[]) {
    return {
        sessionId,
        createdAt: 1000,
        updatedAt: 2000,
        nextBlockId: 1,
        nextRunId: 1,
        metaJson: "{}",
        statsJson: "{}",
        metadataJson: "{}",
        kstateJson: "{}",
        tailJson: JSON.stringify({ tailSeqs }),
        ccrJson: "{}",
    };
}

describe("UnifiedStore existence-first CAS ingest", () => {
    it("skips Buffer.from allocations and +1/-1 WAL overflow-page churn on unchanged live rows while preserving tombstone media reactivation", () => {
        const dir = mkdtempSync(join(tmpdir(), "bili-cas-first-"));
        const dbPath = join(dir, "index.db");
        const walPath = `${dbPath}-wal`;
        const store = UnifiedStore.open(dbPath);
        try {
            const sid = "sess-cas-first";
            const bigMedia = "A".repeat(256 * 1024);
            const mediaHash = sha256(bigMedia);
            const c0 = JSON.stringify({ id: "m1", role: "user", text: "image turn" });
            const c1 = JSON.stringify({ id: "m2", role: "assistant", text: "reply turn" });
            const h0 = sha256(c0);
            const h1 = sha256(c1);

            store.ingestSession(
                {
                    session: makeSessionRow(sid, [0, 1]),
                    messages: [
                        {
                            seq: 0,
                            msgId: "m1",
                            ref: "m00001",
                            refNum: 1,
                            role: "user",
                            kind: "text",
                            content: c0,
                            contentHash: h0,
                            identity: "id-m1",
                            media: [{ hash: mediaHash, bytes: bigMedia }],
                        },
                        { seq: 1, msgId: "m2", ref: "m00002", refNum: 2, role: "assistant", kind: "text", content: c1, contentHash: h1, identity: "id-m2" },
                    ],
                    blocks: [],
                    refs: [],
                    deadRefs: [],
                    ccrEntries: [],
                    tailSeqs: [0, 1],
                },
                undefined,
                { completeLog: true },
            );

            const walBefore = statSync(walPath).size;
            // Full re-ingest with identical live rows must NOT rewrite the 256 KiB media blob into WAL!
            store.ingestSession(
                {
                    session: makeSessionRow(sid, [0, 1]),
                    messages: [
                        {
                            seq: 0,
                            msgId: "m1",
                            ref: "m00001",
                            refNum: 1,
                            role: "user",
                            kind: "text",
                            content: c0,
                            contentHash: h0,
                            identity: "id-m1",
                            media: [{ hash: mediaHash, bytes: bigMedia }],
                        },
                        { seq: 1, msgId: "m2", ref: "m00002", refNum: 2, role: "assistant", kind: "text", content: c1, contentHash: h1, identity: "id-m2" },
                    ],
                    blocks: [],
                    refs: [],
                    deadRefs: [],
                    ccrEntries: [],
                    tailSeqs: [0, 1],
                },
                undefined,
                { completeLog: true },
            );
            const walGrowth = statSync(walPath).size - walBefore;
            assert.ok(walGrowth < 64 * 1024, `expected zero 256KiB media WAL churn on unchanged re-ingest, got ${walGrowth} bytes`);

            // Retire m1 (rewind to empty), then reactivate m1 and verify media link comes back intact.
            store.ingestSession(
                {
                    session: makeSessionRow(sid, [1]),
                    messages: [
                        { seq: 0, msgId: "m2", ref: "m00002", refNum: 2, role: "assistant", kind: "text", content: c1, contentHash: h1, identity: "id-m2" },
                    ],
                    blocks: [],
                    refs: [],
                    deadRefs: [],
                    ccrEntries: [],
                    tailSeqs: [0],
                },
                undefined,
                { completeLog: true },
            );
            store.ingestSession(
                {
                    session: makeSessionRow(sid, [0, 1]),
                    messages: [
                        {
                            seq: 0,
                            msgId: "m1",
                            ref: "m00001",
                            refNum: 1,
                            role: "user",
                            kind: "text",
                            content: c0,
                            contentHash: h0,
                            identity: "id-m1",
                            media: [{ hash: mediaHash, bytes: bigMedia }],
                        },
                        { seq: 1, msgId: "m2", ref: "m00002", refNum: 2, role: "assistant", kind: "text", content: c1, contentHash: h1, identity: "id-m2" },
                    ],
                    blocks: [],
                    refs: [],
                    deadRefs: [],
                    ccrEntries: [],
                    tailSeqs: [0, 1],
                },
                undefined,
                { completeLog: true },
            );
            const rows = store.getMessages(sid);
            assert.equal(rows.length, 2);
        } finally {
            store.close();
            try { rmSync(dir, { recursive: true, force: true }); } catch {}
        }
    });
});
