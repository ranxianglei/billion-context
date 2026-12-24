import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, truncateSync, unlinkSync } from "node:fs";
import type { CompressionState } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { refreshIncomingImageIndexFromCores } from "../src/image-restore.js";

// Minimal 1x1 PNG base64
const PNG_1X1_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeState(): CompressionState {
    return {
        blocks: [],
        nextBlockId: 1,
        nextRunId: 1,
        stats: { compressionCount: 0, totalSavedTokens: 0 },
        messageRefs: {
            nextNum: 2,
            byRaw: { "msg-img-1": "m00001" },
            byRef: { m00001: "msg-img-1" },
        },
        deadRefs: {},
    } as unknown as CompressionState;
}

describe("image-restore statSync-verified spillCache", () => {
    it("serves cached spill metadata in O(1) and repairs deleted or truncated spill files on disk", () => {
        const state = makeState();
        const msg: BiliMessage = {
            id: "msg-img-1",
            role: "user",
            text: "[image]",
            contentType: "text",
            imageBase64: PNG_1X1_B64,
            imageMediaType: "image/png",
        };
        const sid = `test-spill-cache-${Date.now()}`;
        const idx1 = refreshIncomingImageIndexFromCores([msg], state, sid, undefined);
        const entry1 = idx1.get("m00001")?.[0];
        assert.ok(entry1, "initial spill must produce an entry");
        assert.ok(existsSync(entry1.path), "spilled image file must exist on disk");
        assert.ok(entry1.bytes > 0);

        // Second turn hits spillCache and returns identical entry
        const idx2 = refreshIncomingImageIndexFromCores([msg], state, sid, undefined);
        const entry2 = idx2.get("m00001")?.[0];
        assert.deepEqual(entry2, entry1);

        // Truncate file on disk -> cache invalidates and repairs file
        truncateSync(entry1.path, 2);
        const idx3 = refreshIncomingImageIndexFromCores([msg], state, sid, undefined);
        const entry3 = idx3.get("m00001")?.[0];
        assert.ok(entry3);
        assert.equal(entry3.bytes, entry1.bytes, "truncated spill file must be repaired immediately");

        // Delete file on disk -> cache invalidates and re-spills file
        unlinkSync(entry1.path);
        const idx4 = refreshIncomingImageIndexFromCores([msg], state, sid, undefined);
        const entry4 = idx4.get("m00001")?.[0];
        assert.ok(entry4);
        assert.ok(existsSync(entry4.path), "deleted spill file must be re-spilled immediately");
        try { unlinkSync(entry4.path); } catch {}
    });
});
