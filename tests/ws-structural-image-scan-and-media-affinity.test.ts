import assert from "node:assert/strict";
import test from "node:test";
import { neutralTurns } from "../src/affinity-neutral.ts";
import { parsedBodyMightCarryImages } from "../src/image-restore.ts";

const PNG_1X1_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("structural image scan detects images across all 4 wire shapes without serialization", () => {
    assert.equal(
        parsedBodyMightCarryImages(
            { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "plain text" }] }] },
            "responses",
        ),
        false,
    );
    assert.equal(
        parsedBodyMightCarryImages(
            {
                input: [
                    {
                        type: "function_call_output",
                        call_id: "c1",
                        output: [{ type: "input_image", image_url: `data:image/png;base64,${PNG_1X1_B64}` }],
                    },
                ],
            },
            "responses",
        ),
        true,
    );
    assert.equal(parsedBodyMightCarryImages({ messages: [{ role: "user", content: "hello" }] }, "openai"), false);
    assert.equal(
        parsedBodyMightCarryImages(
            { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_1X1_B64}` } }] }] },
            "openai",
        ),
        true,
    );
    assert.equal(parsedBodyMightCarryImages({ messages: [{ role: "user", content: "hello" }] }, "anthropic"), false);
    assert.equal(
        parsedBodyMightCarryImages(
            {
                messages: [
                    {
                        role: "user",
                        content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1_B64 } }],
                    },
                ],
            },
            "anthropic",
        ),
        true,
    );
    assert.equal(parsedBodyMightCarryImages({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }, "google"), false);
    assert.equal(
        parsedBodyMightCarryImages(
            { contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: PNG_1X1_B64 } }] }] },
            "google",
        ),
        true,
    );
});

test("affinity-neutral collapses >64KiB inline base64 media leaves deterministically without multi-copy string churn", () => {
    const bigB64A = `data:image/png;base64,${"A".repeat(2 * 1024 * 1024)}`;
    const bigB64B = `data:image/png;base64,${"A".repeat(2 * 1024 * 1024 - 1)}B`;
    const makeMessages = (dataUrl: string) => [
        { role: "user", content: "capture screenshot" },
        { type: "function_call", call_id: "c1", name: "screenshot", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: [{ type: "input_image", image_url: dataUrl }] },
    ];

    const t0 = performance.now();
    const turnsA1 = neutralTurns(makeMessages(bigB64A));
    const turnsA2 = neutralTurns(makeMessages(bigB64A));
    const turnsB = neutralTurns(makeMessages(bigB64B));
    const elapsedMs = performance.now() - t0;

    assert.deepEqual(turnsA1, turnsA2);
    assert.notDeepEqual(turnsA1, turnsB);
    const toolBody = turnsA1.find((t) => t.kind === "tool")?.text ?? "";
    assert.match(toolBody, /\[bili-media-sha256:\d+:[0-9a-f]{64}\]/);
    assert.ok(toolBody.length < 512);
    assert.ok(elapsedMs < 500, `expected fast SHA-256 media collapse, took ${elapsedMs.toFixed(1)}ms`);

    const smallDataUrl = `data:image/png;base64,${PNG_1X1_B64}`;
    const smallTurns = neutralTurns(makeMessages(smallDataUrl));
    assert.ok((smallTurns.find((t) => t.kind === "tool")?.text ?? "").includes(smallDataUrl));
});
