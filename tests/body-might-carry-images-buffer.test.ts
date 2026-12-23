import assert from "node:assert/strict";
import test from "node:test";
import { bodyMightCarryImages } from "../src/image-restore.js";

test("bodyMightCarryImages supports zero-copy Buffer scan across all wire protocols and Unicode escapes", () => {
    const plain = Buffer.from(JSON.stringify({ model: "gpt-5", input: [{ role: "user", content: "hello world" }] }), "utf8");
    assert.equal(bodyMightCarryImages(plain, "responses"), false);
    assert.equal(bodyMightCarryImages(plain, "openai"), false);
    assert.equal(bodyMightCarryImages(plain, "anthropic"), false);
    assert.equal(bodyMightCarryImages(plain, "google"), false);

    const dataUrlBuf = Buffer.from('{"input":[{"type":"input_image","image_url":"data:image/png;base64,AAAA"}]}', "utf8");
    assert.equal(bodyMightCarryImages(dataUrlBuf, "responses"), true);
    assert.equal(bodyMightCarryImages(dataUrlBuf, "openai"), true);
    assert.equal(bodyMightCarryImages(dataUrlBuf, "anthropic"), true);
    assert.equal(bodyMightCarryImages(dataUrlBuf, "google"), false);

    const anthropicB64 = Buffer.from('{"messages":[{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"AAAA"}}]}]}', "utf8");
    assert.equal(bodyMightCarryImages(anthropicB64, "anthropic"), true);
    assert.equal(bodyMightCarryImages(anthropicB64, "responses"), false);

    const googleInline = Buffer.from('{"contents":[{"parts":[{"inlineData":{"mimeType":"image/png","data":"AAAA"}}]}]}', "utf8");
    assert.equal(bodyMightCarryImages(googleInline, "google"), true);
    assert.equal(bodyMightCarryImages(googleInline, "openai"), false);

    // RFC 8259 Unicode-escaped markers must still be detected on Buffers
    const escapedData = Buffer.from('{"url":"\\u0064ata:image/png;base64,AAAA"}', "utf8");
    assert.equal(bodyMightCarryImages(escapedData, "responses"), true);
    const escapedGoogle = Buffer.from('{"parts":[{"\\u0069nlineData":{"data":"AAAA"}}]}', "utf8");
    assert.equal(bodyMightCarryImages(escapedGoogle, "google"), true);

    // Large Buffer (>16 MiB) scans directly without allocating a UTF-8 string
    const pad = Buffer.alloc(16 * 1024 * 1024, 0x20);
    const tail = Buffer.from('{"url":"data:image/jpeg;base64,/9j/"}', "utf8");
    const big = Buffer.concat([pad, tail]);
    assert.equal(bodyMightCarryImages(big, "responses"), true);
});
