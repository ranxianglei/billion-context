import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createCore, defaultConfig, defaultPrompts, type CoreMessage } from "acp-kernel";
import { responsesToCore, patchResponsesInput, type ResponseInputItem } from "acp-kernel/wire";
import { estimateRawBodyTokens, preflightCompress, type PreflightDeps } from "../src/preflight.ts";
import { isPreflightFailFast, type Prepared } from "../src/server.ts";
import { createSession } from "../src/session.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { installFoldTeardown, makeFoldHarness } from "./helpers/preflight-fold.ts";

// Issue #9437: egress is default-ON, so a plain e2e request latches the session
// as an egress session and preflight skips the fold (the egress flow table is the
// content authority). The fold itself is still exercised here by driving
// preflightCompressIfNeeded directly over a NON-latched session whose messages
// carry explicit ids — the #9380 harness pattern. The wire-projection contract
// (opaque encrypted_content survives the fold rebuild) is asserted on the
// rebuilt outbound body.
//
// Review m1 note: the original test's two #7537 forward sub-cases (a single huge
// message body, and an oversized tool DESCRIPTION) are not re-pinned here. The
// message-body forward is covered by the dedicated
// tests/issue7537-preflight-passthrough.test.ts. The tool-description forward has
// no non-latching equivalent: a tool description is wire tools-array mass, not a
// compressible message range, so it is not a fold-geometry concern — and the
// original e2e never reached those assertions under eg-on anyway (its fold tests
// failed earlier on the summaries>0 contract).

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
            // Continuation turn on the SAME session: the fold already committed
            // its blocks and brought the payload under the window, so a second
            // run must not summarize anything new — summaryCalls stays flat.
            // Pins "fold once; continuation turns add no summaries".
            const afterFirst = h.summaryCalls();
            await h.run();
            assert.equal(h.summaryCalls(), afterFirst,
                "a continuation turn on the folded session must not re-trigger summarization");
        } finally {
            await h.teardown();
        }
    });
}

// The #7537 "unfoldable over-window body forwards" contract is covered by the
// dedicated tests/issue7537-preflight-passthrough.test.ts (doomed-payload
// forward, measured-over-window accept, message-count gate). It is not repeated
// here: this file's concern is the wire-projection FOLD contract above.

// This test calls preflightCompress (the kernel walk) DIRECTLY, bypassing
// preflightCompressIfNeeded's egress gate, so it is NOT eg-on dependent and runs
// as-is under egress default-ON. It pins the wire-projection-savings / epoch-
// confirmation interaction: while foldEpochConfirmPending is set, the walk's fit
// judgment must follow the REAL measured wire tokens (measureWireTokens), not the
// paused-view estimate — paused (hook reports a fitting 10K) must fold nothing,
// real measure (15K/orig message) must fold. Restored verbatim from the
// pre-migration file (review M1: it was dropped with no replacement coverage;
// grep measureWireTokens tests/ had zero hits before this restore).
test("wire projection savings remain foldable while epoch confirmation is pending", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const core = createCore();
    const messages: CoreMessage[] = Array.from({ length: 24 }, (_, index) => ({
        id: `wire-message-${index}`, role: index % 2 ? "assistant" : "user", contentType: "text",
        text: `Evidence ${index}. ` + "Retain the accepted findings and concrete constraints. ".repeat(20),
    }));
    const originalIds = new Set(messages.map(message => message.id));
    const config = defaultConfig(100_000, {
        preserveRecentMessages: 0, preserveRecentTokens: 0,
        compress: { minCompressRange: 100, minSummaryLength: 50, maxSummaryLength: 20000 },
    });
    const session = createSession("wire-futility");
    session.stats.requests = 1;
    session.stats.lastInputTokens = 10_000;
    session.metadata.foldEpochConfirmPending = true;
    session.state = core.processTurn({ messages, state: session.state, config,
        tokenCount: 200_000, renderTags: "text-only" }).state;
    let calls = 0;
    const upstream = http.createServer((request, response) => {
        request.resume();
        request.on("end", () => {
            calls++;
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ output_text: SUMMARY }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    assert.ok(address && typeof address !== "string");
    try {
        const measureWireTokens = (view: CoreMessage[]) => view.reduce((sum, message) =>
            sum + (originalIds.has(message.id) ? 15_000 : 100), 0);
        const deps: PreflightDeps = {
            core, session, config, prompts: defaultPrompts, protocol: "responses",
            url: `http://127.0.0.1:${address.port}`, model: "fixture", headers: {},
            measureWireTokens, log: () => {},
        };
        const paused = await preflightCompress({ ...deps, measureWireTokens: () => 10_000 }, messages);
        assert.equal(paused.fitsWindow, true);
        assert.equal(calls, 0);
        const result = await preflightCompress(deps, messages);
        assert.ok(calls > 0);
        assert.ok(result.compressedRanges > 0);
        assert.equal(result.fitsWindow, true);
        assert.equal(result.failure, undefined);
        assert.ok(session.state.blocks.every(block => block.summary === SUMMARY));
    } finally {
        upstream.close(); upstream.closeAllConnections();
    }
});
