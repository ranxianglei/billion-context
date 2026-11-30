import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Jimp } from "jimp";
import { googleToCore, coreToGoogle, type GoogleRequestBody } from "acp-kernel/wire";
import { READ_ORIGINAL_IMAGE_TOOL_NAME } from "../src/compress-tool.js";
import { applyImageRescalePass, clearRescaleEncodeCache } from "../src/image-rescale.js";
import { decodeImageDims } from "../src/image-tokens.js";
import { createSession } from "../src/session.js";

process.env.BILI_CONFIG_FILE = "/nonexistent/bili-google-tool-images.json";
process.env.BILI_IMAGE_RESCALE = "1";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const image = (data = PNG, displayName?: string) => ({ inlineData: { mimeType: "image/png", data, ...(displayName ? { displayName } : {}) } });
const responsePart = (parts: unknown[], response: unknown = { output: "captured" }, name = "screenshot") => ({ functionResponse: { id: "capture", name, response, parts } });

test("nested rescale exemptions stay within the returned image and function response", async () => {
    const large = (await new Jimp({ width: 512, height: 256, color: 0x88aaccff }).getBuffer("image/png")).toString("base64");
    const different = (await new Jimp({ width: 512, height: 256, color: 0x112233ff }).getBuffer("image/png")).toString("base64");
    const receipt = `Billion original image receipt v1 sha256=${createHash("sha256").update(Buffer.from(large, "base64")).digest("hex")}`;
    const preserved = [
        { inlineData: { mimeType: "application/pdf", data: large } },
        { inlineData: { mimeType: "audio/wav", data: large } },
        { inlineData: { data: large } },
        { fileData: { mimeType: "image/png", fileUri: "gs://bucket/image.png" } },
        image(),
    ];
    const input = googleToCore({ contents: [{ role: "user", parts: [
        responsePart([image(large), image(different), ...preserved], { output: [{ text: receipt }] }, "ipython"),
        responsePart([image(large)], { output: "ordinary" }),
        responsePart([image(large)], { output: "restored" }, READ_ORIGINAL_IMAGE_TOOL_NAME),
    ] }] } as GoogleRequestBody).msgs;
    const original = JSON.stringify(input);
    const session = createSession("nested-rescale-exemptions");
    const output = await applyImageRescalePass(input, { session, sessionId: session.id, maxDim: 16, toolArmed: false, log: () => {} });
    const responses = coreToGoogle(output).flatMap(c => c.parts).filter(p => p.functionResponse).map(p => p.functionResponse!);
    assert.equal(responses[0].parts![0].inlineData!.data, large);
    assert.notEqual(responses[0].parts![1].inlineData!.data, different, "the receipt only protects its matching image");
    assert.deepEqual(responses[0].parts!.slice(2), preserved, "non-image, remote and already-small parts keep their bytes");
    assert.notEqual(responses[1].parts![0].inlineData!.data, large, "the sibling output cannot borrow the receipt");
    assert.equal(responses[2].parts![0].inlineData!.data, large, "the direct read-original output remains intact");
    assert.equal(output.filter(m => m.id.startsWith("acp_imgnote_")).length, 2);
    assert.equal(JSON.stringify(input), original);
});

for (const model of ["gemini-test", "claude-test"]) {
    test(`nested Google rescale survives the ${model} core round-trip with exact refs`, async () => {
        clearRescaleEncodeCache();
        const large = (await new Jimp({ width: 512, height: 256, color: 0x88aaccff }).getBuffer("image/png")).toString("base64");
        const request = { contents: [
            { role: "user", parts: [{ text: "capture" }] },
            { role: "model", parts: [{ functionCall: { id: "capture", name: "screenshot", args: {} } }] },
            { role: "user", parts: [responsePart([image(large, "shot.png")], { image: { $ref: "shot.png" }, detail: "keep" })] },
        ] } as GoogleRequestBody;
        const input = googleToCore(request).msgs;
        const original = JSON.stringify(input);
        const session = createSession(`nested-rescale-${model}`);
        const tool = input.find(m => m.role === "tool")!;
        session.state.messageRefs.byRaw[tool.id] = "m00123";
        const output = await applyImageRescalePass(input, { session, sessionId: session.id, maxDim: 16, toolArmed: true, log: () => {} });
        assert.notEqual(output, input);
        const rendered = coreToGoogle(output, { model });
        const parts = rendered[rendered.length - 1].parts;
        const fr = parts.find(p => p.functionResponse)!.functionResponse!;
        const inline = fr.parts![0].inlineData!;
        assert.notEqual(inline.data, large);
        assert.deepEqual(decodeImageDims(inline.data), { w: 16, h: 8 });
        assert.deepEqual(fr.response, { image: { $ref: "shot.png" }, detail: "keep" });
        assert.equal((inline as { displayName?: string }).displayName, "shot.png");
        const note = parts.find(p => typeof p.text === "string")!.text!;
        assert.equal(note, '[bili][resized] 本图已降采样/downsampled: now 16×8 (0KB), original 512×256 (1KB). (≈10.8×) Call acp_read_original_image("m00123") to read the original when full-resolution detail matters (small text, colors, alignment). 需要原分辨率细节时调用该工具读取原图,按需读取。');
        assert.equal(parts[model.startsWith("claude") ? 0 : 1].functionResponse, fr);
        assert.equal(JSON.stringify(input), original, "only the outbound copy changes");
    });
}
