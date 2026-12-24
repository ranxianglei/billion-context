import assert from "node:assert/strict";
import test from "node:test";
import { splitMediaContent } from "../src/storage/identity.ts";

test("splitMediaContent: zero-regex O(N) linear scanner handles multi-MiB base64 data URLs without V8 stack overflow", () => {
    const bigPayload = "A".repeat(4 * 1024 * 1024); // 4 MiB base64 payload (used to blow V8 Irregexp stack)
    const smallPayload = "B".repeat(512); // < 2048 threshold, left inline
    const raw = JSON.stringify({
        role: "user",
        content: [
            { type: "input_image", image_url: `data:image/png;base64,${bigPayload}` },
            { type: "input_image", image_url: `data:image/jpeg;base64,${smallPayload}` },
            { type: "input_text", text: "not a url;base64,AAAA" },
        ],
    });
    const res = splitMediaContent(raw);
    assert.equal(res.media.length, 1);
    assert.equal(res.media[0]!.bytes, bigPayload);
    assert.ok(res.content.includes(`data:image/png;base64,{$media:${res.media[0]!.hash}}`));
    assert.ok(res.content.includes(`data:image/jpeg;base64,${smallPayload}`));
    assert.ok(res.content.includes("not a url;base64,AAAA"));
});
