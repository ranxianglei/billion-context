import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createInitialState, type CoreMessage } from "acp-kernel";
import { UnifiedStore } from "../src/storage/store.ts";
import { planIngest } from "../src/storage/ingest.ts";
import { UnifiedShadow } from "../src/storage/shadow.ts";

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

function mkTempDb(): { dir: string; dbPath: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-delta-rawsplit-"));
    return { dir, dbPath: path.join(dir, "index.db") };
}

function makeImageMessages(count: number, imageBytesEach: number): CoreMessage[] {
    const msgs: CoreMessage[] = [];
    for (let i = 0; i < count; i++) {
        const prefix = Buffer.from(`img-seed-${i}-`).toString("base64");
        const pad = String.fromCharCode(65 + (i % 26)).repeat(Math.max(0, imageBytesEach - prefix.length));
        const b64 = prefix + pad;
        msgs.push({
            id: `img-msg-${i}`,
            role: "user",
            contentType: "text",
            text: "[image]",
            wireIndex: i,
            imagePart: true,
            imageBase64: b64,
            imageMediaType: "image/png",
            rawResponseImagePart: { type: "input_image", image_url: `data:image/png;base64,${b64}` },
        } as unknown as CoreMessage);
    }
    return msgs;
}

function mkLegacySession(id: string, msgs: CoreMessage[]) {
    return {
        id,
        createdAt: 1_700_000_000_000,
        lastSeen: 1_700_000_001_000,
        state: createInitialState(),
        stats: { requests: 2, inputTokens: 0, outputTokens: 0, lastInputTokens: 0 },
        meta: { protocol: "responses", createdAt: 1_700_000_000_000, updatedAt: 1_700_000_001_000 },
        blockContents: new Map(),
        metadata: {},
        lastMessages: msgs,
        lastMessagesFolded: false,
    };
}

test("planIngestDelta stays on path=delta when only volatile wireIndex shifts on boundary message and rejects tampered CAS blobs", () => {
    const { dir, dbPath } = mkTempDb();
    let shadow: UnifiedShadow | null = null;
    try {
        shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "full", BILI_ROLLOUT_EGRESS_PLANE: "0" }, (r) => r as never);
        assert.ok(shadow);
        const m0 = { id: "m0", role: "user", contentType: "text", text: "hello", wireIndex: 0 } as unknown as CoreMessage;
        const m1 = { id: "m1", role: "assistant", contentType: "text", text: "world", wireIndex: 1 } as unknown as CoreMessage;
        shadow.record(mkLegacySession("wire-index-delta", [m0, m1]) as never, { lastMessages: [m0, m1] });
        const deltasBefore = shadow.stats.deltaIngests;

        const m1Shifted = { id: "m1", role: "assistant", contentType: "text", text: "world", wireIndex: 2 } as unknown as CoreMessage;
        const m2 = { id: "m2", role: "user", contentType: "text", text: "next", wireIndex: 3 } as unknown as CoreMessage;
        shadow.record(mkLegacySession("wire-index-delta", [m0, m1Shifted, m2]) as never, { lastMessages: [m0, m1Shifted, m2] });
        assert.equal(shadow.stats.deltaIngests, deltasBefore + 1, "wireIndex shift on boundary must still hit path=delta");
        shadow.close();
        shadow = null;

        const store = UnifiedStore.open(dbPath, undefined, { legacyTables: true });
        assert.equal(store.verifyBoundaryContentIdentity("00".repeat(32), "ff".repeat(32)), false);
        store.close();
    } finally {
        shadow?.close();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
});

test("getMessages({ rawSplit: true }) avoids hydrating multi-hundred-KiB media BLOBs while BatchedViewVerification verifies cleanly", () => {
    const { dir, dbPath } = mkTempDb();
    let store: UnifiedStore | null = null;
    let shadow: UnifiedShadow | null = null;
    try {
        store = UnifiedStore.open(dbPath, undefined, { legacyTables: true });
        const msgs = makeImageMessages(4, 256 * 1024);
        const legacy = mkLegacySession("raw-split-verify", msgs);
        assert.equal(store.ingestSession(planIngest(legacy as never)), true);

        const rawRows = store.getMessages("raw-split-verify", { rawSplit: true });
        assert.equal(rawRows.length, 4);
        for (const r of rawRows) {
            assert.ok(r.content.length < 4096, `rawSplit row should stay tiny (<4 KiB), got ${r.content.length}`);
            assert.ok(r.content.includes("$media"), "rawSplit row should retain $media CAS pointer");
        }
        const hydratedRows = store.getMessages("raw-split-verify");
        assert.ok(hydratedRows[0]!.content.length > 200_000, "default getMessages still hydrates full media");
        store.close();
        store = null;

        shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "shadow", BILI_ROLLOUT_EGRESS_PLANE: "0" }, (r) => r as never);
        assert.ok(shadow);
        shadow.record(legacy as never);
        assert.equal(shadow.stats.verifySamples, 1);
        assert.equal(shadow.stats.verifyDrift, 0);
        assert.equal(shadow.stats.verifyOk, 1);
    } finally {
        shadow?.close();
        store?.close();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
});
