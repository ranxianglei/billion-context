import test from "node:test";
import assert from "node:assert/strict";
import { responsesToCore, patchResponsesInput, type ResponseInputItem } from "acp-kernel/wire";
import { estimateRawBodyTokens } from "../src/preflight.ts";
import { isPreflightFailFast, type Prepared } from "../src/server.ts";
import { installFoldTeardown, makeFoldHarness } from "./helpers/preflight-fold.ts";

// Issue #9437: egress is default-ON, so a plain e2e request latches the session
// as an egress session and preflight skips the fold (the egress flow table is the
// content authority). The fold itself is still exercised here by driving
// preflightCompressIfNeeded directly over a NON-latched session whose messages
// carry explicit ids — the #9380 harness pattern. The wire-projection contract
// (opaque encrypted_content survives the fold rebuild) is asserted on the
// rebuilt outbound body.

installFoldTeardown();

const SUMMARY = "Historical decisions, completed investigation, and the accepted constraints are preserved. Continue the current task with these findings.";
const WINDOW = 1_100_000;

function wireFixture() {
    const seed = [{ type: "message", role: "user", content: "Begin the wire accounting fixture." }];
    const input: ResponseInputItem[] = [...seed];
    const opaque = new Map<string, string>();
    for (let index = 0; index < 70; index++) {
        const id = `reasoning-${index}`;
        const encrypted = `${index}-` + "Q".repeat(70_000);
        opaque.set(id, encrypted);
        input.push({ type: "message", role: "user",
            content: `Turn ${index}. ` + "Historical evidence and accepted constraints. ".repeat(40) });
        input.push({ type: "reasoning", id, encrypted_content: encrypted, summary: [] });
        input.push({ type: "message", role: "assistant", content: `Completed investigation ${index}.` });
    }
    input.push({ type: "message", role: "user", content: "Continue with the established decisions." });
    const body = { model: "fixture", stream: true, input };
    return { body, opaque };
}

for (const pluginMode of [false, true]) {
    test(`Responses wire mass triggers preflight and shrinks with its projection (plugin=${pluginMode})`, async () => {
        const { body, opaque } = wireFixture();
        assert.ok(estimateRawBodyTokens(body) > WINDOW, "fixture must exceed the window before the fold");
        const projection = responsesToCore(body, {});
        const h = await makeFoldHarness({
            messages: projection.msgs,
            mode: "overflow",
            protocol: "responses",
            model: "fixture",
            summaryText: SUMMARY,
            fixedWindow: WINDOW,
            configWindow: WINDOW,
            lastInputTokens: 10_000,
            wireBodyFor: (msgs) => JSON.stringify({ ...body, input: patchResponsesInput(projection, msgs) }),
            preparedExtra: { responsesProjection: projection },
            ...(pluginMode ? { reqHeaders: { "x-bili-plugin": "1" } } : {}),
            configOptions: {
                preserveRecentMessages: 2, preserveRecentTokens: 500,
                compress: { minCompressRange: 100, minSummaryLength: 50, maxSummaryLength: 20000 },
            },
        });
        try {
            const outcome = await h.run();
            assert.ok(h.summaryCalls() > 0, "wire mass must trigger at least one summarization call");
            assert.ok(!isPreflightFailFast(outcome), "the fold must bring the wire under the window, not fail fast");
            const rebuilt = outcome as Prepared;
            const wire = typeof rebuilt.body === "string" ? rebuilt.body : rebuilt.body.toString("utf8");
            const forwarded = JSON.parse(wire);
            assert.ok(estimateRawBodyTokens(forwarded) < WINDOW,
                "the rebuilt outbound wire must shrink below the window");
            for (const item of (forwarded.input ?? []) as Array<Record<string, unknown>>) {
                if (item.type === "reasoning") {
                    assert.equal(item.encrypted_content, opaque.get(String(item.id)),
                        "opaque encrypted_content must survive the fold rebuild byte-for-byte");
                }
            }
            assert.ok(h.activeBlocks().length > 0, "the fold must commit at least one summary block");
        } finally {
            await h.teardown();
        }
    });
}

// The #7537 "unfoldable over-window body forwards" contract is covered by the
// dedicated tests/issue7537-preflight-passthrough.test.ts (doomed-payload
// forward, measured-over-window accept, message-count gate). It is not repeated
// here: this file's concern is the wire-projection FOLD contract above.
