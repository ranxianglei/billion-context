import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { createCore } from "acp-kernel";
import { responsesToCore, patchResponsesInput, type ResponseInputItem } from "acp-kernel/wire";
import { resolveDecompress } from "../src/decompress-shared.ts";
import { isPreflightFailFast, type Prepared, type PreflightFailFast } from "../src/server.ts";
import { installFoldTeardown, makeFoldHarness } from "./helpers/preflight-fold.ts";

// Issue #9437: egress is default-ON, so a plain e2e request latches the session
// and preflight skips the fold. The image-budget fold contract is exercised here
// by driving preflightCompressIfNeeded directly over a NON-latched session whose
// messages come from responsesToCore (so every image rides the CoreMessage
// rawResponsesItem sidecar that messageImages/imageReserveFor read). The wire
// body and its post-fold rebuild both go through patchResponsesInput, which is
// what keeps opaque image parts intact for surviving items.

installFoldTeardown();

// An actual PNG: deterministic dimensions, incompressible pixels, and valid CRCs.
function png(): Buffer {
    const chunk = (type: string, data: Buffer): Buffer => {
        const body = Buffer.concat([Buffer.from(type), data]);
        let crc = 0xffffffff;
        for (const byte of body) {
            crc ^= byte;
            for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
        }
        const header = Buffer.alloc(4), tail = Buffer.alloc(4);
        header.writeUInt32BE(data.length); tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
        return Buffer.concat([header, body, tail]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(256, 0); header.writeUInt32BE(256, 4); header[8] = 8; header[9] = 2;
    const rows = Array.from({ length: 256 }, () => Buffer.concat([Buffer.from([0]), randomBytes(256 * 3)]));
    return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}

const SUMMARY = "The historical screenshot was inspected. Keep its image retrieval reference, the accepted decisions, and the current task constraints when continuing the work.";

for (const mode of ["all-images", "remaining-images", "upstream-overflow"] as const) {
    test(`preflight image budget: ${mode}`, async () => {
        const pixels = png(), base64 = pixels.toString("base64");
        const partial = mode !== "all-images";
        const limit = partial ? 8_000 : 12_000;
        const liveImage = partial ? `data:image/png;base64,${png().toString("base64")}` : undefined;
        const input: ResponseInputItem[] = [
            { type: "message", role: "user", content: "Begin the screenshot investigation." },
            { type: "message", role: "assistant", content: "The historical evidence and decisions follow." },
            { type: "message", role: "user", content: [{ type: "input_text", text: "Inspect this historical screenshot. " + "evidence details ".repeat(180) }, { type: "input_image", image_url: `data:image/png;base64,${base64}`, detail: "high" }] },
        ];
        for (let i = 0; i < 12; i++) input.push({ type: "message", role: i % 2 ? "user" : "assistant", content: `Historical turn ${i}. ` + "preserve decisions and constraints ".repeat(40) });
        input.push({ type: "message", role: "user", content: partial ? [
            { type: "input_text", text: "Continue using these current screenshots and the accepted findings." },
            { type: "input_image", image_url: liveImage, detail: "high" },
            { type: "input_image", image_url: liveImage, detail: "high" },
        ] : "Continue using the accepted findings." });
        const body = { model: "test", stream: true, input };
        const projection = responsesToCore(body, {});
        const h = await makeFoldHarness({
            messages: projection.msgs,
            mode: "overflow",
            protocol: "responses",
            model: "test",
            summaryText: SUMMARY,
            fixedWindow: limit,
            configWindow: limit,
            lastInputTokens: 70_000,
            wireBodyFor: (msgs) => JSON.stringify({ ...body, input: patchResponsesInput(projection, msgs) }),
            preparedExtra: { responsesProjection: projection },
            optsExtra: { imageBilling: partial ? "pixels" : "bytes" },
            configOptions: { preserveRecentMessages: 2, preserveRecentTokens: 500 },
            ...(mode === "upstream-overflow" ? { overflowArmTokens: limit, lastInputTokensSource: "overflow-arm" as const } : {}),
        });
        if (partial) {
            h.session.metadata.learnedImageCosts = { "127.0.0.1": { cost: 20_000, seen: 1, ts: Date.now(), fp: "pixels:0" } };
        }
        try {
            const outcome = await h.run();
            assert.ok(h.summaryCalls() > 0, "folding must not be declared futile from text savings alone");
            if (mode === "upstream-overflow") {
                assert.ok(isPreflightFailFast(outcome), "confirmed upstream overflow must not be bypassed by image arbitration");
                assert.equal((outcome as PreflightFailFast).status, 502);
                return;
            }
            assert.ok(!isPreflightFailFast(outcome), "the fold must bring the payload under the window");
            const rebuilt = outcome as Prepared;
            const wire = typeof rebuilt.body === "string" ? rebuilt.body : rebuilt.body.toString("utf8");
            assert.ok(!wire.includes(base64), "the folded image must leave the actual outbound wire");
            assert.ok(wire.includes(SUMMARY), "the summary must ride the rebuilt wire");
            assert.equal((wire.match(/"input_image"/g) ?? []).length, partial ? 2 : 0, "only the protected live images remain");
            const ref = h.summaryRequests.join("\n").match(/\[image: png 256x256 · (m\d+)\]/)?.[1];
            assert.ok(ref, "summary input retains a resolvable image reference");
            const restored = resolveDecompress({ imageRef: ref }, { core: createCore(), config: h.config, messages: [], session: h.session, log: () => {} });
            assert.equal(restored.outcome, "success", restored.text);
            const file = restored.text.match(/\n  (.+\.png)/)?.[1];
            assert.ok(file, restored.text);
            assert.deepEqual(readFileSync(file), pixels, "retrieval restores the original pixels exactly");
        } finally {
            await h.teardown();
        }
    });
}
