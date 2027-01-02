/**
 * #9963 Bug C regression: the compress receipt anchor must reach the client on
 * the REASONING channel, not be dropped by the visibility-marker renderer.
 *
 * The bug: bookEgressCompressFold appends <bili-anchor rid=N> to the receipt
 * (#10014/#10159), but buildVisibilityMarker renders only the first line (B#1
 * contract) and the marker is a client-side noise element — so the anchor never
 * reached the client and the post-fold re-anchor never happened.
 *
 * The fix: runCompressLoop emits the receipt anchor on the adapter's REASONING
 * channel (the proven per-turn anchor path, #9036/#9470), which the client
 * persists as a reasoning part and findLastAnchorIndex reads. The visible marker
 * stays heading-only (B#1 intact).
 *
 * Drives the REAL runCompressLoop on an egress session with an openai compress
 * tool call, captures the wire output, and asserts the reasoning anchor frame.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_CONFIG_FILE = "/nonexistent-hermetic-9963c.json";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CoreMessage } from "acp-kernel";
import { createCore, createInitialState, defaultConfig, assignRefs, emptyRefMap } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { runCompressLoop, createOpenaiAdapter } from "../src/loop/index.ts";
import { buildVisibilityMarker } from "../src/loop/core.ts";

setRegistryForTest({});

function msg(i: number, role: "user" | "assistant"): CoreMessage {
    return { id: `r${i}`, role, text: `message ${i} ` + "A".repeat(400), ts: 1_700_000_000_000 + i * 1000 } as unknown as CoreMessage;
}
function hermeticConfig() {
    const config = defaultConfig(128000, {
        preserveRecentMessages: 5,
        preserveRecentTokens: 50,
        compress: { minCompressRange: 1, maxSummaryLength: 20000, minSummaryLength: 10 },
    } as Parameters<typeof defaultConfig>[1]);
    (config as { egressPlaneOn?: boolean }).egressPlaneOn = true;
    return config;
}
const frame = (delta: Record<string, unknown>, finishReason?: string) =>
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta, finish_reason: finishReason ?? null }] })}\n\n`;

test("#9963 Bug C: compress receipt anchor rides the reasoning channel to the client; visible marker stays heading-only (B#1)", async () => {
    const sid = "sess-9963c-receipt-anchor";
    const dir = mkdtempSync(join(tmpdir(), "bili-9963c-"));
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    try {
        const kernel = createCore({ timestamps: true });
        const config = hermeticConfig();
        const msgs = Array.from({ length: 20 }, (_, i) => msg(i + 1, i % 2 ? "assistant" : "user"));
        const session = {
            id: sid, meta: { protocol: "openai" },
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0 },
            metadata: { egressAuthority: true }, state: createInitialState(),
            createdAt: Date.now(), lastSeen: Date.now(), blockContents: new Map(), inFlight: 0, persisted: false,
        };
        session.state.messageRefs = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
        const warm = kernel.processTurn({ messages: msgs, state: session.state, config, tokenCount: 800, tokenCountSource: "usage" });
        session.state = warm.state;
        recordEgressTurn(planEgressTurn({ store: store.egressOpLogStore()!, sessionId: sid, prev: undefined, conversation: msgs, systemText: "sys", nowMs: 5_000_000 }));
        const foldSrc = egressOpLogSource(session as never)!;

        // Re-request after the fold: a plain completed openai turn.
        const origFetch = globalThis.fetch;
        globalThis.fetch = (async () => new Response(frame({ role: "assistant", content: "continued" }) + frame({}, "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
        try {
            const compressArgs = JSON.stringify({ content: [{ startRef: "m00001", endRef: "m00005", summary: "Folded early exchange " + "S".repeat(120) }] });
            const round1 =
                frame({ role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_cmp", type: "function", function: { name: "compress", arguments: compressArgs } }] }) +
                frame({}, "tool_calls") + "data: [DONE]\n\n";
            const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: () => {}, protocol: "openai" };
            const chunks: Buffer[] = [];
            for await (const chunk of runCompressLoop(new Response(round1, { status: 200 }).body!, ctx as never, { model: "gpt", messages: [], stream: true }, { url: "http://mock", headers: {} }, createOpenaiAdapter({ model: "gpt" }))) chunks.push(chunk);
            const wire = Buffer.concat(chunks).toString("utf8");

            // The receipt anchor MUST reach the client on a reasoning_content frame.
            const reasoningFrames = wire.split("\n\n").filter((l) => l.startsWith("data: ") && l.includes("reasoning_content"));
            const anchorFrame = reasoningFrames.find((l) => /<bili-anchor rid=\\?"\d+\\?"><\/bili-anchor>/.test(l));
            assert.ok(anchorFrame, "Bug C: a reasoning_content frame must carry the compress receipt <bili-anchor> (got wire: " + wire.slice(0, 600) + ")");

            // B#1: the visible 📦 marker stays heading-only — no anchor in the content frames.
            const marker = buildVisibilityMarker("compress", "📦 [ACP] Compressed m00001–m00005 → 1 block(s).\n<bili-anchor rid=\"9\"></bili-anchor>");
            assert.ok(!marker.includes("bili-anchor"), "B#1: buildVisibilityMarker must not leak the anchor into the visible marker");
            const contentFrames = wire.split("\n\n").filter((l) => l.startsWith("data: ") && l.includes("📦"));
            for (const f of contentFrames) assert.ok(!f.includes("bili-anchor"), "B#1: the visible 📦 marker content frame must not carry the anchor");
        } finally { globalThis.fetch = origFetch; }
    } finally { store.closeQuietly?.(); rmSync(dir, { recursive: true, force: true }); }
});
