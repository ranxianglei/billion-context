// #7852 (dup of #7816, dead-range facet): the remember-dead span memory (#2638)
// is applied by every PREPARE surface (nudge offer) and by preflight, but the
// LIVE recompute surfaces — acp_status's "Compressible ranges", the compress
// recovery hint, and the requireRecommendation gate's live side — bypass it.
// Result: acp_status advertises a span the gate (prepare-offer side) refuses,
// the refusal receipt points the model back at that same list, and the retry
// loop climbs into the breaker. The fix makes the live recompute apply the
// SAME filterDeadRanges every other advertised surface applies: a span the
// host remembers as structurally dead is advertised NOWHERE and refused at the
// gate; when a covering block dies (snapshot subsumption) the span reappears
// on every surface at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "acp-kernel";
import { createCore, createInitialState, assignRefs, emptyRefMap, defaultConfig } from "acp-kernel";
import { parseCompressInput } from "../src/compress-tool.ts";
import { liveCompressionRanges } from "../src/acp-status.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { recordDeadRange, deadSkipKeys } from "../src/dead-ranges.ts";
import { storeUnpromptedGate } from "../src/unprompted-gate.ts";

const SUM = "SUMMARY-PAYLOAD-LONG-ENOUGH-FOR-THE-KERNEL-MIN-LENGTH-CHECK-XYZ";

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void; logs: string[] };

function makeCtx(messages: CoreMessage[], overrides?: Record<string, unknown>): Ctx {
    const logs: string[] = [];
    return {
        core: createCore(),
        config: defaultConfig(200000, overrides as never),
        messages,
        session: {
            id: "issue7852-test",
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 100000, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
            pendingRetrievals: [],
        },
        log: (m: string) => { logs.push(m); },
        logs,
    };
}

function withRefs(ctx: Ctx): Ctx {
    const res = assignRefs(ctx.messages, { existing: emptyRefMap(), nextIndex: 0 });
    ctx.session.state.messageRefs = res.map;
    return ctx;
}

function textMsg(id: string, role: "user" | "assistant", text: string): CoreMessage {
    return { id, role, contentType: "text", text };
}

/** Nine 5000-char messages; preserveRecentMessages 2 keeps m8-m9 protected,
 *  so m1-m7 are the live fold space (same geometry as issue5683). */
function freshCtx(): Ctx {
    const msgs = Array.from({ length: 9 }, (_, i) => textMsg(`raw_${i + 1}`, i % 2 === 0 ? "user" : "assistant", "x".repeat(5000)));
    return withRefs(makeCtx(msgs, { preserveRecentMessages: 2, preserveRecentTokens: 0 }));
}

function runApply(ctx: Ctx, args: unknown): string {
    return applyRanges(parseCompressInput(args), ctx).text;
}

function gateOn(ctx: Ctx): void {
    storeUnpromptedGate(ctx.session, { nudgeInjected: false, requireNudge: false, requireRecommendation: true });
}

test("#7852: a remember-dead span is dropped from the live recompute (acp_status parity)", () => {
    const ctx = freshCtx();
    const before = liveCompressionRanges(ctx);
    assert.ok(before && before.ranges.length > 0, "fixture must yield a live recommendation set");
    const [dead] = before.ranges;
    // Simulate the #2638 memory: a preflight preview of this exact span
    // returned the kernel's structural "no new compressible messages" verdict.
    recordDeadRange(ctx.session, dead.startRef, dead.endRef, []);
    const after = liveCompressionRanges(ctx);
    assert.ok(after, "live recompute still yields a nudge decision");
    const stillListed = after.ranges.filter((r) => r.startRef === dead.startRef && r.endRef === dead.endRef);
    assert.equal(stillListed.length, 0, `remembered-dead span ${dead.startRef}–${dead.endRef} must NOT be advertised by the live surface:\n` + JSON.stringify(after.ranges));
});

test("#7852: the requireRecommendation gate refuses a remember-dead span the live surface no longer advertises", () => {
    const ctx = freshCtx();
    const before = liveCompressionRanges(ctx);
    assert.ok(before && before.ranges.length > 0);
    const [dead] = before.ranges;
    recordDeadRange(ctx.session, dead.startRef, dead.endRef, []);
    gateOn(ctx);
    const out = runApply(ctx, { content: [{ startId: dead.startRef, endId: dead.endRef, summary: SUM }] });
    assert.ok(out.startsWith("[Compression REFUSED"), `dead span must be refused at the gate, got: ${out.slice(0, 200)}`);
    assert.ok(out.includes("requireRecommendation"), "receipt names the knob:\n" + out);
    assert.ok(out.includes(`${dead.startRef}–${dead.endRef}`), "offending span named:\n" + out);
    assert.equal(ctx.session.state.blocks.length, 0, "nothing folded");
});

test("#7852: non-dead live spans are unaffected (exact-key filter, no over-suppression)", () => {
    const ctx = freshCtx();
    const before = liveCompressionRanges(ctx);
    assert.ok(before && before.ranges.length >= 2, "fixture must yield at least two live ranges");
    const [dead, live] = before.ranges;
    recordDeadRange(ctx.session, dead.startRef, dead.endRef, []);
    const after = liveCompressionRanges(ctx);
    assert.ok(after, "live recompute intact");
    assert.ok(after.ranges.some((r) => r.startRef === live.startRef && r.endRef === live.endRef), "the non-dead range must stay advertised:\n" + JSON.stringify(after.ranges));
    gateOn(ctx);
    const out = runApply(ctx, { content: [{ startId: live.startRef, endId: live.endRef, summary: SUM }] });
    assert.ok(out.startsWith("[Compressed"), `non-dead live span must pass the gate, got: ${out.slice(0, 200)}`);
});

test("#7852: a covering block dying invalidates the dead entry — the span reappears on the live surface", () => {
    const ctx = freshCtx();
    // Fold m1-m4 first so an active block exists at record time.
    const first = runApply(ctx, { content: [{ startId: "m00001", endId: "m00004", summary: SUM }] });
    assert.ok(first.startsWith("[Compressed"), `setup fold failed: ${first.slice(0, 160)}`);
    const block = ctx.session.state.blocks.find((b) => b.active);
    assert.ok(block, "an active block must exist for the snapshot");
    const before = liveCompressionRanges(ctx);
    assert.ok(before && before.ranges.length > 0, "a live range must remain after the setup fold");
    const [dead] = before.ranges;
    recordDeadRange(ctx.session, dead.startRef, dead.endRef, []);
    assert.ok(deadSkipKeys(ctx.session).has(`${dead.startRef}:${dead.endRef}`), "entry recorded");
    const whileDead = liveCompressionRanges(ctx);
    assert.ok(whileDead && !whileDead.ranges.some((r) => r.startRef === dead.startRef && r.endRef === dead.endRef), "dead span hidden while its snapshot blocks live");
    // The block dies (distillation/deactivation) → snapshot subsumption wakes the entry.
    block.active = false;
    assert.ok(!deadSkipKeys(ctx.session).has(`${dead.startRef}:${dead.endRef}`), "entry must be pruned once its snapshot block dies");
    const revived = liveCompressionRanges(ctx);
    assert.ok(revived && revived.ranges.some((r) => r.startRef === dead.startRef && r.endRef === dead.endRef), "the span must reappear once the memory is invalidated:\n" + JSON.stringify(revived?.ranges));
});
