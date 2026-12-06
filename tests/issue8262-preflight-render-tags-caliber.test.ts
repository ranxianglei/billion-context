/**
 * #8262: preflight size-estimate caliber must match the lane's outbound render
 * strategy.
 *
 * The four CPU probe sites in preflight (recentZoneBoundaryRef, the tier-
 * recovery measureEst, the main fold loop, and the relaxed probe) used to
 * hardcode `renderTags: "text-only"` when estimating the outbound payload.
 * Once a lane renders outbound with a different strategy (e.g. the OpenAI
 * chat lane's "text-plus-tool-result" after #8260), those estimates measure a
 * view whose tag bytes do NOT match what actually goes out — a systematic
 * under/over-count proportional to the number of tagged messages.
 *
 * Fix: thread the lane's render strategy through PreflightDeps.renderTags and
 * use `deps.renderTags ?? "text-only"` at every probe, so the estimate's tag
 * caliber equals the outbound caliber. (Absent renderTags keeps the legacy
 * text-only behavior byte-for-byte.)
 *
 * This test pins the direction of the effect: for the SAME over-window
 * session, the text-only estimate must exceed the none estimate, because
 * text-only renders one ACP tag per text message into the view the estimate
 * measures while none renders no tags. Before the fix the probes ignored the
 * strategy (always text-only), so both runs produced the identical estimate
 * and this assertion failed.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";
import { createCore, defaultConfig, defaultPrompts, type CoreMessage } from "acp-kernel";
import { preflightCompress, type PreflightDeps } from "../src/preflight.ts";
import { _liveUpstreamTimersForTest, _resetFetchUtilForTest } from "../src/fetch-util.ts";
import { getSession } from "../src/session.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _resetForTest as resetRegistryForTest } from "../src/registry.ts";

process.env.NODE_ENV = "test";
_setStoreForTest(new SessionStore({ enabled: false }));

const SUMMARY = "Summary: the range contained only repeated filler data.";

afterEach(() => {
    assert.equal(_liveUpstreamTimersForTest(), 0, "each attempt releases its upstream idle timer");
    _resetFetchUtilForTest();
    resetRegistryForTest();
});

function padTo(head: string, totalChars: number): string {
    return head + "x".repeat(Math.max(0, totalChars - head.length));
}

function makeServer(bodies: Record<string, unknown>[]): http.Server {
    const server = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
            const body = JSON.parse(raw);
            bodies.push(body);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: SUMMARY } }] }));
        });
    });
    return server;
}

async function runPreflight(
    window: number,
    messages: CoreMessage[],
    renderTags: PreflightDeps["renderTags"],
): Promise<{ estimate: number; ranges: number }> {
    const bodies: Record<string, unknown>[] = [];
    const server = makeServer(bodies);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const logs: string[] = [];
    try {
        const session = getSession(`caliber-${randomUUID()}`);
        const config = defaultConfig(window);
        config.preserveRecentMessages = 0;
        config.preserveRecentTokens = 0;
        const deps: PreflightDeps = {
            core: createCore(), session, config,
            prompts: defaultPrompts, protocol: "openai",
            renderTags,
            url: `http://127.0.0.1:${port}/v1/messages`,
            headers: {}, model: "test-model",
            log: (_level, message) => logs.push(message),
        };
        const result = await preflightCompress(deps, messages);
        return { estimate: result.payloadEstimate, ranges: result.compressedRanges };
    } finally {
        server.close();
        await once(server, "close");
    }
}

function fillerMessages(n: number, charsPerMsg: number): CoreMessage[] {
    const messages: CoreMessage[] = [];
    for (let i = 0; i < n; i++) {
        messages.push({ id: `msg${i}`, role: i % 2 === 0 ? "user" : "assistant", contentType: "text", text: padTo(`MSG_${i}_`, charsPerMsg) });
    }
    return messages;
}

test("#8262 preflight estimate renders with the lane's strategy (text-only > none)", async () => {
    // 40 text messages x 2000 chars ~= 40 x 500 tokens = 20K tokens.
    // Window 16K -> over the window, so the fold loop runs the probes.
    const messages = fillerMessages(40, 2000);
    const window = 16_000;

    const none = await runPreflight(window, messages, "none");
    const textOnly = await runPreflight(window, messages, "text-only");

    // text-only renders one ACP tag per text message into the measured view;
    // none renders no tags. The tag bytes are the caliber the issue is about,
    // so the text-only estimate must strictly exceed the none estimate.
    assert.ok(
        textOnly.estimate > none.estimate,
        `text-only estimate (${textOnly.estimate}) must exceed none estimate (${none.estimate}): the probes must render with the lane's strategy, not a hardcoded text-only`,
    );
});

test("#8262 absent renderTags keeps the legacy text-only caliber", async () => {
    // A lane that does not stamp a strategy (renderTags undefined) must keep
    // the historical text-only estimate — the ?? "text-only" fallback.
    const messages = fillerMessages(40, 2000);
    const window = 16_000;

    const absent = await runPreflight(window, messages, undefined);
    const textOnly = await runPreflight(window, messages, "text-only");

    assert.equal(
        absent.estimate,
        textOnly.estimate,
        "absent renderTags must fall back to the legacy text-only estimate",
    );
});
