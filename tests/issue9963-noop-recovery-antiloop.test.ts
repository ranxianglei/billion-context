// #9963 (no-op loop): the no-op recovery offer must NEVER re-advertise a span
// overlapping the range the model just tried and the kernel refused. Live
// incident: the receipt re-recommended exactly m00247–m00307 which it had just
// rejected, and the model obeys the listed refs over the "do not repeat" prose
// → endless no-op storm. The guard enforces no-repeat structurally.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { assignRefs, createCore, defaultConfig, emptyRefMap, type CoreMessage } from "acp-kernel";
import { parseCompressInput } from "../src/compress-tool.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { getSession } from "../src/session.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { storeUnpromptedGate } from "../src/unprompted-gate.ts";

_setStoreForTest(new SessionStore({ enabled: true }));
const SUMMARY = "The earlier synthetic work is complete; preserve its conclusions and the remaining recent messages.";

function makeCtx(count: number, preserveRecentMessages = 5): RewriteCtx {
    const messages: CoreMessage[] = Array.from({ length: count }, (_, i) => ({
        id: `raw-${i + 1}`, role: i === count - 1 ? "user" : "assistant",
        contentType: "text", text: `Synthetic message ${i + 1}. ` + "x".repeat(6000),
    }));
    const session = getSession(`noop-guard-${randomUUID()}`);
    session.state.messageRefs = assignRefs(messages, { existing: emptyRefMap(), nextIndex: 0 }).map;
    storeUnpromptedGate(session, { nudgeInjected: false, requireNudge: false, requireRecommendation: false, postComPressTail: true });
    return { core: createCore(), config: defaultConfig(200000, { preserveRecentMessages, preserveRecentTokens: 0 }), messages, session, log: () => {} };
}
const request = (ctx: RewriteCtx, s: string, e: string) => applyRanges(parseCompressInput({ content: [{ startId: s, endId: e, summary: SUMMARY }] }), ctx);
const num = (r: string) => Number(r.replace(/\D/g, ""));
function advertised(text: string): Array<[number, number]> {
    const hint = text.split("Current compressible ranges")[1];
    if (!hint) return [];
    return [...hint.matchAll(/(m\d+)\s*[–-]\s*(m\d+)/g)].map((m) => [num(m[1]), num(m[2])]);
}
const overlaps = (a: [number, number], b: [number, number]) => Math.max(a[0], b[0]) <= Math.min(a[1], b[1]);

test("no-op recovery offer is disjoint from the rejected range (covered retry)", () => {
    const ctx = makeCtx(12);
    assert.equal(request(ctx, "m00003", "m00004").outcome, "applied");
    const rejected = request(ctx, "m00003", "m00004"); // covered → no-op
    assert.ok(rejected.text.startsWith("[Compression no-op"), rejected.text);
    const offers = advertised(rejected.text);
    assert.ok(offers.length > 0, "eligible gap must still be offered");
    for (const o of offers) assert.ok(!overlaps(o, [3, 4]), `offer ${o} must not overlap rejected m00003–m00004`);
});

test("no-op recovery never re-lists the identical rejected span (wide covered retry)", () => {
    const ctx = makeCtx(14, 4);
    assert.equal(request(ctx, "m00001", "m00002").outcome, "applied");
    assert.equal(request(ctx, "m00005", "m00006").outcome, "applied");
    // m00003–m00004 is an eligible gap; rejecting the covered bookends must not
    // suppress the gap, but any offer overlapping a rejected bookend is dropped.
    const rejected = request(ctx, "m00001", "m00002");
    assert.ok(rejected.text.startsWith("[Compression no-op"), rejected.text);
    for (const o of advertised(rejected.text)) assert.ok(!overlaps(o, [1, 2]), `offer ${o} overlaps rejected m00001–m00002`);
    const rejected2 = request(ctx, "m00005", "m00006");
    for (const o of advertised(rejected2.text)) assert.ok(!overlaps(o, [5, 6]), `offer ${o} overlaps rejected m00005–m00006`);
});
