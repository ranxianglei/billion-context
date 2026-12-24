import assert from "node:assert/strict";
import test from "node:test";
import { createCore, defaultConfig } from "acp-kernel";
import { createSession } from "../src/session.ts";
import { liveCompressionRanges } from "../src/acp-status.ts";

test("liveCompressionRanges: uses raw pre-fold compressMessages so screenRecommendedUnits never zeroes out ranges on folded sessions", () => {
    const warnings: string[] = [];
    const core = createCore({ warn: (m) => warnings.push(m) });
    const cfg = defaultConfig(100_000);
    const session = createSession("sess-live-ranges-double-fold");

    const rawMsgs = Array.from({ length: 24 }, (_, i) => ({
        id: `raw_${i}`,
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        contentType: "text" as const,
        text: `Message ${i}: ` + "content ".repeat(450),
    }));
    const t1 = core.processTurn({ messages: rawMsgs, state: session.state, config: cfg, tokenCount: 60_000, renderTags: "none" });
    session.state = t1.state;
    const applied = core.applyCompression({
        messages: rawMsgs,
        state: session.state,
        config: cfg,
        ranges: [{ startRef: "m00001", endRef: "m00004", summary: "Summary of first 4 messages with plenty of detail to pass min length." }],
    });
    assert.equal(applied.state.blocks.length, 1);
    session.state = applied.state;

    const t2 = core.processTurn({ messages: rawMsgs, state: session.state, config: cfg, tokenCount: 60_000, renderTags: "none" });
    session.state = t2.state;
    const foldedView = t2.messages;
    assert.ok(foldedView.length < rawMsgs.length);

    warnings.length = 0;
    const live = liveCompressionRanges({ core, config: cfg, session, messages: foldedView, compressMessages: rawMsgs });
    assert.ok(live && live.ranges.length > 0, `expected non-empty live ranges, warnings=${warnings.join(" | ")}`);
    assert.ok(!warnings.some((w) => w.includes("funnel zeroed with material present")));
});
