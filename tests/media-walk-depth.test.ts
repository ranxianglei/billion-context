import assert from "node:assert/strict";
import test from "node:test";
import { mediaBytesOfWireBody } from "../src/agent/media-bytes.ts";

function nested(raw: string): string {
    return '{"wrapper":['.repeat(10_000) + raw + "]}".repeat(10_000);
}

test("media accounting handles deeply nested JSON objects and arrays", () => {
    const raw = nested('{"source":{"type":"base64","data":"aGVsbG8="}}');
    assert.equal(mediaBytesOfWireBody(raw), Buffer.byteLength("aGVsbG8="));
});

test("deep text remains billed as text and malformed JSON is ignored", () => {
    assert.equal(mediaBytesOfWireBody(nested('{"type":"text","text":"data:image/png;base64,aGVsbG8="}')), 0);
    assert.equal(mediaBytesOfWireBody('{"source":'), 0);
});

test("iterative traversal preserves sibling media accounting rules", () => {
    const media = "data:image/png;base64,aGVsbG8=";
    const raw = JSON.stringify({
        content: [
            { source: { type: "base64", data: "ab==" } },
            { type: "redacted_thinking", data: "cd==" },
            { image_url: media },
            { image_url: { url: media } },
            { file_data: media },
            { input_audio: { data: "ef==" } },
            { inlineData: { data: "gh==" } },
            { type: "text", text: media },
            { url: "https://example.com/image.png" },
            null,
        ],
    });
    assert.equal(mediaBytesOfWireBody(raw), 4 * 4 + 3 * Buffer.byteLength(media));
});

test("#8409: OpenAI nested image_url OBJECT form is counted via the generic url arm", () => {
    // dsh-connect-madao / pi-ai emit {"type":"image_url","image_url":{"url":"data:..."}}.
    // The string-form `image_url` arm does NOT carry this shape — the walker's
    // generic `typeof v.url === "string"` arm counts the nested url when it
    // descends into the image_url object. Pin it so a future "optimization"
    // that drops the generic url arm cannot silently re-bill image bytes as text.
    const media = "data:image/png;base64,aGVsbG8=";
    const raw = JSON.stringify({ type: "image_url", image_url: { url: media } });
    assert.equal(mediaBytesOfWireBody(raw), Buffer.byteLength(media));
});
