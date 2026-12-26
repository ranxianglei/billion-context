// #9228 (CCR removal): range restore (startId/endId) was a CCR content-store
// feature (#1179). With CCR gone, a range-arg decompress is refused loudly
// instead of silently restoring the whole block. (The decompress wire schema
// never advertised startId/endId — only blockId/toFile/full, base and HEAD
// alike — so this refusal defends undocumented/legacy args.) This pins BOTH
// halves of that contract:
//   1. any non-blank startId/endId  -> failure with the "no longer supported"
//      refusal + a copy-pasteable whole-block retry;
//   2. blank / whitespace / one-sided range fields -> "unspecified" (#1712),
//      i.e. a whole-block restore, never a failure.
// (The pre-#9228 coverage lived in tests/decompress-empty-range.test.ts, which
// also exercised CCR arming; that file was removed with CCR. The blank=unspecified
// semantics it pinned for #1712 are preserved here.)
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BILI_PERSIST = "0";
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "bili-range-removed-"));

import { createCore, defaultConfig, type Config, type CoreMessage } from "acp-kernel";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { getSession } from "../src/session.ts";
import { applyRanges } from "../src/stream.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { resolveDecompress, type ProxyToolCtx } from "../src/decompress-shared.ts";

const pad = (n: number): string => String(n).padStart(5, "0");

function makeMsgs(): CoreMessage[] {
    const msgs: CoreMessage[] = [];
    for (let i = 0; i < 20; i++) {
        msgs.push({
            id: `h_${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: `<acp dir="req" tokens="2K" type="text">m${pad(i + 1)}</acp>\nHistorical detail ${i}. ${"x".repeat(2000)}`,
        });
    }
    return msgs;
}

type FoldResult = {
    core: ReturnType<typeof createCore>;
    config: Config;
    session: ReturnType<typeof getSession>;
    msgs: CoreMessage[];
    blockId: string;
};

// Build a session holding one active compressed block (same shape as
// decompress-image-ref-dispatch.test.ts — no CCR, the block is recoverable by a
// whole-block decompress, which is the only path that remains after #9228).
function fold(): FoldResult {
    const core = createCore();
    const config = applyCompressSettings(defaultConfig(200_000), 200_000, {}) as Config;
    const session = getSession(`d9228-${Math.random().toString(36).slice(2)}`);
    const raw = makeMsgs();
    const turn = core.processTurn({ messages: raw, state: session.state, config, tokenCount: 9999, renderTags: "text-only" });
    session.state = turn.state;
    const ctx = { core, config, messages: turn.messages, session, log: () => {} };
    applyRanges(parseCompressInput({ content: [{ startId: "m00001", endId: "m00007", summary: "Early history: messages 1-7 covered initial setup.", topic: "Early history" }] }), ctx);
    const block = [...session.state.blocks].find((b) => b.active);
    assert.ok(block, "a block was created");
    return { core, config, session, msgs: turn.messages, blockId: block.blockId };
}

function ctxOf(f: FoldResult): ProxyToolCtx {
    return { core: f.core, config: f.config, messages: f.msgs, session: f.session, log: () => {} };
}

const REFUSAL = /range restore \(startId\/endId\) is no longer supported/;

test("#9228: a non-blank startId is refused with the whole-block retry, not silently restored", () => {
    const f = fold();
    const r = resolveDecompress({ blockId: f.blockId, startId: "m00002" }, ctxOf(f));
    assert.equal(r.outcome, "failure", `expected failure, got: ${r.text.slice(0, 160)}`);
    assert.match(r.text, REFUSAL, r.text);
    assert.ok(r.text.includes(`{"blockId":"${f.blockId}"}`), `copy-pasteable whole-block retry: ${r.text}`);
});

test("#9228: a non-blank endId is refused the same way", () => {
    const f = fold();
    const r = resolveDecompress({ blockId: f.blockId, endId: "m00004" }, ctxOf(f));
    assert.equal(r.outcome, "failure", r.text.slice(0, 160));
    assert.match(r.text, REFUSAL, r.text);
    assert.ok(r.text.includes(`{"blockId":"${f.blockId}"}`), r.text);
});

test("#9228: BOTH range fields non-blank is refused too (no partial-range path remains)", () => {
    const f = fold();
    const r = resolveDecompress({ blockId: f.blockId, startId: "m00002", endId: "m00004" }, ctxOf(f));
    assert.equal(r.outcome, "failure", r.text.slice(0, 160));
    assert.match(r.text, REFUSAL, r.text);
});

test("#1712 (preserved): blank + whitespace range fields stay 'unspecified' -> whole-block restore", () => {
    const f = fold();
    for (const args of [
        { blockId: f.blockId, startId: "", endId: "" },
        { blockId: f.blockId, startId: "   ", endId: "\t" },
        { blockId: f.blockId, startId: "" },
        { blockId: f.blockId, endId: "" },
        { blockId: f.blockId },
    ]) {
        const r = resolveDecompress(args, ctxOf(f));
        assert.equal(r.outcome, "success", `${JSON.stringify(args)} must restore, got: ${r.text.slice(0, 160)}`);
        assert.match(r.text, new RegExp(`^\\[Block ${f.blockId} content \\u2014`), r.text.slice(0, 160));
        assert.doesNotMatch(r.text, /FAILED/);
    }
});
