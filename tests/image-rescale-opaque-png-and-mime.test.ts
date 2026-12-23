import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Jimp } from "jimp";
import type { BiliMessage } from "acp-kernel/wire";
import { applyImageRescaleItems, applyImageRescalePass, clearRescaleEncodeCache } from "../src/image-rescale.js";
import { SessionStore, _setStoreForTest } from "../src/persist.js";
import { getSession } from "../src/session.js";

async function makePhotographicPng(w: number, h: number, alpha = 255): Promise<Buffer> {
    const img = new Jimp({ width: w, height: h, color: 0x000000ff });
    const buf = img.bitmap.data;
    let seed = 0x12345678;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            const i = (y * w + x) * 4;
            buf[i] = ((x * 3 + y * 5) ^ (seed >>> 24)) & 0xff;
            buf[i + 1] = ((x * 7 + y * 2) ^ (seed >>> 16)) & 0xff;
            buf[i + 2] = ((x * 11 + y * 13) ^ (seed >>> 8)) & 0xff;
            buf[i + 3] = x === 0 && y === 0 ? alpha : 255;
        }
    }
    return img.getBuffer("image/png");
}

test("opaque <=1600px photographic PNG transcodes to JPEG q=80 and emits image/jpeg MIME across wire writers", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    clearRescaleEncodeCache();
    const session = getSession(`rescale-jpeg-${randomUUID()}`);
    const pngBuf = await makePhotographicPng(1600, 900, 255);
    const pngB64 = pngBuf.toString("base64");
    assert.ok(pngBuf.length > 500 * 1024, `expected heavy photographic PNG, got ${pngBuf.length}`);

    // 1. Responses custom_tool_call_output item path
    const items = [
        {
            type: "custom_tool_call_output",
            call_id: "call_1",
            output: [{ type: "input_image", image_url: `data:image/png;base64,${pngB64}` }],
        },
    ];
    const rescaledItems = await applyImageRescaleItems(items, {
        session,
        sessionId: session.id,
        log: () => {},
        maxDim: 1600,
        toolArmed: true,
    });
    const outArr = (rescaledItems[0] as { output: Array<{ type: string; image_url?: string }> }).output;
    const imgPart = outArr.find((p) => p.type === "input_image");
    assert.ok(imgPart?.image_url?.startsWith("data:image/jpeg;base64,"), "Responses wire writer must emit data:image/jpeg MIME");
    const jpegBytes = Buffer.from(imgPart!.image_url!.split(",")[1]!, "base64").length;
    assert.ok(jpegBytes < pngBuf.length * 0.5, `expected >50% shrink, got ${pngBuf.length} -> ${jpegBytes}`);

    // 2. Anthropic + OpenAI + Google + Bare sidecar writers all emit image/jpeg MIME
    const msgs: BiliMessage[] = [
        {
            id: "a1",
            role: "user",
            contentType: "text",
            text: "[image]",
            rawAnthropicBlock: { type: "image", source: { type: "base64", media_type: "image/png", data: pngB64 } },
        },
        {
            id: "o1",
            role: "user",
            contentType: "text",
            text: "[image]",
            rawOpenaiContent: { type: "image_url", image_url: { url: `data:image/png;base64,${pngB64}` } },
        },
        {
            id: "g1",
            role: "user",
            contentType: "text",
            text: "[image]",
            rawGoogleParts: [{ inlineData: { mimeType: "image/png", data: pngB64 } }],
        },
        {
            id: "b1",
            role: "user",
            contentType: "text",
            text: "[image]",
            imageBase64: pngB64,
            imageMediaType: "image/png",
        },
    ];
    const outMsgs = await applyImageRescalePass(msgs, {
        session,
        sessionId: session.id,
        log: () => {},
        maxDim: 1600,
        toolArmed: true,
    });
    const a1 = outMsgs.find((m) => m.id === "a1")!;
    const o1 = outMsgs.find((m) => m.id === "o1")!;
    const g1 = outMsgs.find((m) => m.id === "g1")!;
    const b1 = outMsgs.find((m) => m.id === "b1")!;
    assert.equal(((a1.rawAnthropicBlock as { source: { media_type: string } }).source).media_type, "image/jpeg");
    assert.ok((((o1.rawOpenaiContentParts as Array<{ image_url?: { url: string } }>)[0])?.image_url?.url ?? "").startsWith("data:image/jpeg;base64,"));
    assert.equal(((g1.rawGoogleParts as Array<{ inlineData?: { mimeType: string } }>)[0])?.inlineData?.mimeType, "image/jpeg");
    assert.equal(b1.imageMediaType, "image/jpeg");
});

test("alpha-transparent PNG never degrades to JPEG", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    clearRescaleEncodeCache();
    const session = getSession(`rescale-alpha-${randomUUID()}`);
    const alphaPng = await makePhotographicPng(1200, 900, 128);
    const msgs: BiliMessage[] = [
        {
            id: "alpha1",
            role: "user",
            contentType: "text",
            text: "[image]",
            imageBase64: alphaPng.toString("base64"),
            imageMediaType: "image/png",
        },
    ];
    const out = await applyImageRescalePass(msgs, {
        session,
        sessionId: session.id,
        log: () => {},
        maxDim: 1600,
        toolArmed: true,
    });
    const alpha1 = out.find((m) => m.id === "alpha1")!;
    assert.equal(alpha1.imageMediaType, "image/png");
});
