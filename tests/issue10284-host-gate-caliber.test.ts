import { test } from "node:test";
import assert from "node:assert/strict";
import type { Config, CoreMessage } from "acp-kernel";
import { createCore, createInitialState, assignRefs, emptyRefMap, defaultConfig } from "acp-kernel";
import type { Session } from "../src/session.ts";
import { liveCompressionRanges } from "../src/acp-status.ts";

// #10284 (Review B finding 2): the HOST inspection/recovery gates must use the
// same reasoning-aware reclaimable caliber as the kernel nudge/apply, or they
// hide the very ranges the nudge lists. acp_status's liveCompressionRanges is
// the inspection surface the model is told to recheck — it must show a
// reasoning-heavy range (small visible text, large thinkingTokens sidecar) that
// the kernel offers, not re-filter it out on visible chars alone.

const R = 8000;

function reasoningTurns(): CoreMessage[] {
    return [
        { id: "m0", role: "user", contentType: "text", text: "go" },
        { id: "m1", role: "assistant", contentType: "tool-call", toolName: "shell", toolCallId: "c1", text: "ls", thinkingTokens: R },
        { id: "m2", role: "tool", contentType: "tool-result", toolCallId: "c1", text: "ok" },
        { id: "m3", role: "assistant", contentType: "text", text: "done" },
        { id: "m4", role: "user", contentType: "text", text: "next" },
        { id: "m5", role: "assistant", contentType: "tool-call", toolName: "read", toolCallId: "c2", text: "cat", thinkingTokens: R },
        { id: "m6", role: "tool", contentType: "tool-result", toolCallId: "c2", text: "ok" },
        { id: "m7", role: "assistant", contentType: "text", text: "done" },
        { id: "m8", role: "user", contentType: "text", text: "latest" },
    ];
}

function makeCtx(): { core: ReturnType<typeof createCore>; config: Config; messages: CoreMessage[]; session: Session; compressMessages: CoreMessage[] } {
    const messages = reasoningTurns();
    const config = defaultConfig(100000);
    config.compress.minCompressRange = 5000;
    config.nudge.maxContextLimitPct = 0.75;
    config.nudge.emergencyThresholdPct = 0.95;
    config.egressPlaneOn = true;
    config.preserveRecentMessages = 0;
    config.preserveRecentTokens = 0;
    const state = createInitialState();
    state.messageRefs = assignRefs(messages, { existing: emptyRefMap(), nextIndex: 1 }).map;
    const session: Session = {
        id: "host-caliber-test",
        meta: {},
        stats: {
            requests: 1, tokensSaved: 0, inputTokens: 90000, cachedTokens: 0, outputTokens: 0,
            cacheSamples: 0, lastInputTokens: 90000, compressCreditTokens: 0, contextTokens: 90000,
            lastInputTokensSource: "usage", contextTokensSource: "usage", localInputEstimate: 0,
        } as Session["stats"],
        metadata: {},
        state,
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
    } as Session;
    return { core: createCore(), config, messages, session, compressMessages: messages };
}

test("#10284 host: acp_status liveCompressionRanges shows the reasoning-heavy range the nudge offers", () => {
    const ctx = makeCtx();
    const live = liveCompressionRanges(ctx);
    assert.ok(live, "a nudge decision exists at usage 90%");
    assert.equal(live!.nudge.shouldInject, true, "kernel nudge fires for reasoning-heavy session");
    // The inspection surface must NOT hide the reasoning-heavy range: it carries
    // large reasoningTokens but tiny visible chars; the host gate uses the same
    // additive reclaimable caliber as the kernel.
    const reasoningRange = live!.ranges.find((r) => (r.reasoningTokens ?? 0) >= R);
    assert.ok(reasoningRange, "acp_status lists the reasoning-heavy range (host gate reasoning-aware)");
});
