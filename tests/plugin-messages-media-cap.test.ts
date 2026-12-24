import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { CoreMessage } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { getSession } from "../src/session.ts";
import { rememberPluginMessages, stripOversizeWireMedia } from "../src/plugin.ts";

test("stripOversizeWireMedia leaves <= 8 MiB turns byte-exact (preserves image-rescale and small media)", () => {
    const smallB64 = "A".repeat(200 * 1024); // 200 KiB
    const msgs = [
        {
            id: "m1",
            role: "user",
            contentType: "text",
            text: "screenshot",
            imageBase64: smallB64,
            rawResponseImagePart: { type: "input_image", image_url: `data:image/png;base64,${smallB64}` },
            rawResponsesItem: { type: "message", role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${smallB64}` }] },
        } as unknown as CoreMessage,
    ];
    const out = stripOversizeWireMedia(msgs);
    assert.equal(out, msgs, "below cap must return the exact same array reference");
    assert.equal((out[0] as unknown as Record<string, unknown>).imageBase64, smallB64);
});

test("rememberPluginMessages strips heavy duplicate wire media sidecars when total exceeds 8 MiB", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const sid = `media-cap-${randomUUID()}`;
    const s = getSession(sid);

    const bigB64 = "B".repeat(3 * 1024 * 1024); // 3 MiB per copy x 3 copies = 9 MiB per message (> 8 MiB cap)
    const msgs: CoreMessage[] = [
        {
            id: "m-img-1",
            role: "user",
            contentType: "text",
            text: "analyze screenshot",
            imageBase64: bigB64,
            rawResponseImagePart: { type: "input_image", image_url: `data:image/png;base64,${bigB64}` },
            rawResponsesItem: { type: "message", role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${bigB64}` }] },
            rawAnthropicBlock: { type: "image", source: { type: "base64", data: bigB64 } },
            rawOpenaiContentParts: [{ type: "image_url", image_url: { url: `data:image/png;base64,${bigB64}` } }],
            rawGoogleParts: [{ inlineData: { mimeType: "image/png", data: bigB64 } }],
        } as unknown as CoreMessage,
        {
            id: "m-text-2",
            role: "assistant",
            contentType: "text",
            text: "looks good",
        } as CoreMessage,
    ];

    const beforeBytes = Buffer.byteLength(JSON.stringify(msgs), "utf8");
    rememberPluginMessages(sid, msgs, msgs);
    const stored = s.transient?.pluginMessages;
    assert.ok(stored, "pluginMessages must be populated");
    const afterBytes = Buffer.byteLength(JSON.stringify(stored.processed), "utf8");

    assert.ok(beforeBytes > 15 * 1024 * 1024, `expected heavy input (>15 MiB), got ${beforeBytes}`);
    assert.ok(afterBytes < 4096, `expected stripped pluginMessages (<4 KiB), got ${afterBytes}`);
    assert.equal(stored.processed[0].id, "m-img-1");
    assert.equal(stored.processed[0].text, "analyze screenshot");
    assert.equal(stored.processed[1], msgs[1], "text-only messages stay untouched");
    const rec = stored.processed[0] as unknown as Record<string, unknown>;
    assert.equal(rec.imageBase64, undefined);
    assert.equal(rec.rawResponsesItem, undefined);
    assert.equal(rec.rawResponseImagePart, undefined);
    assert.equal(rec.rawAnthropicBlock, undefined);
    assert.equal(rec.rawOpenaiContentParts, undefined);
    assert.equal(rec.rawGoogleParts, undefined);
});
