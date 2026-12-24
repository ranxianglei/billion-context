import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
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

describe("UnifiedStore UNIQUE(session_id, msg_id, content_hash) self-heal", () => {
    it("reuses existing seq and heals shifted identity instead of leaving dangling tailSeqs pointers", () => {
        const dir = mkdtempSync(join(tmpdir(), "bili-msg-hash-heal-"));
        const dbPath = join(dir, "index.db");
        const store = UnifiedStore.open(dbPath);
        try {
            const sid = "sess-msg-hash-heal";
            const c0 = JSON.stringify({ id: "m1", role: "user", text: "first turn" });
            const c1 = JSON.stringify({ id: "m2", role: "assistant", text: "second turn" });
            const h0 = sha256(c0);
            const h1 = sha256(c1);

            // Initial save with legacy/shifted identity on m2.
            const ok1 = store.ingestSession(
                {
                    session: makeSessionRow(sid, [0, 1]),
                    messages: [
                        { seq: 0, msgId: "m1", ref: "m00001", refNum: 1, role: "user", kind: "text", content: c0, contentHash: h0, identity: "id-m1" },
                        { seq: 1, msgId: "m2", ref: "m00002", refNum: 2, role: "assistant", kind: "text", content: c1, contentHash: h1, identity: "legacy-empty-ident" },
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
            assert.equal(ok1, true);

            // Delta append tries to append m2 with identical (msg_id, content_hash)
            // under its canonical identity: delta MUST reject (return false) so the
            // caller falls back to full ingest instead of writing a phantom tailSeq!
            const deltaAccepted = store.ingestSession(
                {
                    session: makeSessionRow(sid, [0, 1, 2]),
                    messages: [
                        { seq: 2, msgId: "m2", ref: "m00002", refNum: 2, role: "assistant", kind: "text", content: c1, contentHash: h1, identity: "canonical-id-m2" },
                    ],
                    blocks: [],
                    refs: [],
                    deadRefs: [],
                    ccrEntries: [],
                    tailSeqs: [0, 1, 2],
                },
                {
                    trustedSeq: 1,
                    boundaryMsgId: "m2",
                    boundaryHash: h1,
                    trustedTailSeqs: [0, 1],
                },
            );
            assert.equal(deltaAccepted, false, "delta must fall back to full ingest when (msg_id, content_hash) already exists");

            // Full ingest must reuse seq 1 for (m2, h1) and update its identity in place,
            // leaving zero dangling tailSeqs!
            const c2 = JSON.stringify({ id: "m3", role: "user", text: "third turn" });
            const h2 = sha256(c2);
            const okFull = store.ingestSession(
                {
                    session: makeSessionRow(sid, [0, 1, 2]),
                    messages: [
                        { seq: 0, msgId: "m1", ref: "m00001", refNum: 1, role: "user", kind: "text", content: c0, contentHash: h0, identity: "id-m1" },
                        { seq: 1, msgId: "m2", ref: "m00002", refNum: 2, role: "assistant", kind: "text", content: c1, contentHash: h1, identity: "canonical-id-m2" },
                        { seq: 2, msgId: "m3", ref: "m00003", refNum: 3, role: "user", kind: "text", content: c2, contentHash: h2, identity: "id-m3" },
                    ],
                    blocks: [],
                    refs: [],
                    deadRefs: [],
                    ccrEntries: [],
                    tailSeqs: [0, 1, 2],
                },
                undefined,
                { completeLog: true },
            );
            assert.equal(okFull, true);

            const tailSeqs = store.tailSeqs(sid);
            assert.deepEqual(tailSeqs, [0, 1, 2]);
            const rows = store.getMessages(sid, { seqs: tailSeqs ?? undefined });
            assert.equal(rows.length, 3, "every tailSeq pointer must resolve to a live row");
            assert.deepEqual(rows.map((r) => r.msgId), ["m1", "m2", "m3"]);
        } finally {
            store.close();
            try { rmSync(dir, { recursive: true, force: true }); } catch {}
        }
    });
});
