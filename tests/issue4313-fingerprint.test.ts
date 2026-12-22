/**
 * #4313: the compress-receipt fingerprint line carries the covered time
 * range when — and ONLY when — every covered message carries a persisted
 * first-sight stamp. Assertions are exact-string: the line is a pure
 * function of (block, state) with no wall clock, so two calls on the same
 * input must be byte-identical (prefix-cache discipline).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatTagTime, type CompressionBlock, type CompressionState } from "acp-kernel";
import { summaryFingerprintLine, blockCoverageTimes } from "../src/stream.ts";

const T0 = 1760000000000; // fixed epochs; local formatting is delegated to formatTagTime
const T1 = 1760009999000;

// #9062: a block's coverage is its rid interval [startSeq, endSeq]; covered
// raw ids resolve through the state's ref map (blockCoveredRawIds).
function stubBlock(startSeq?: number, endSeq?: number): CompressionBlock {
    return {
        blockId: "b1",
        runId: "r",
        tier: 1,
        summary: "S",
        directBlockIds: [],
        compressedTokens: 10,
        createdAt: T0,
        survivedCount: 0,
        generation: "young",
        active: true,
        startRef: "m00002",
        endRef: "m00005",
        startSeq,
        endSeq,
    } as unknown as CompressionBlock;
}

function stubState(stamps?: Record<string, number>, byRaw?: Record<string, string>): CompressionState {
    return { messageRefs: { byRaw: byRaw ?? {}, byRef: {} }, tsStamps: stamps } as unknown as CompressionState;
}

test("summaryFingerprintLine: excerpt line without a range (labels dropped 2026-11-18)", () => {
    assert.equal(summaryFingerprintLine("b1", "S"), ' · b1 full summary 1ch "S … S"');
    // explicit null behaves like absent (same shape)
    assert.equal(summaryFingerprintLine("b1", "S", null), ' · b1 full summary 1ch "S … S"');
});

test("summaryFingerprintLine: appends the local-time span; pure and byte-stable across calls", () => {
    const expected = ` · b1 full summary 1ch [${formatTagTime(T0)} – ${formatTagTime(T1)}] "S … S"`;
    const a = summaryFingerprintLine("b1", "S", { startTs: T0, endTs: T1 });
    const b = summaryFingerprintLine("b1", "S", { startTs: T0, endTs: T1 });
    assert.equal(a, expected, "appends ' [<local start> – <local end>]' after the fingerprint");
    assert.equal(a, b, "no wall-clock read: identical input ⇒ identical bytes");
});

test("blockCoverageTimes: min/max over stamped covered ids", () => {
    const state = stubState({ idA: T1, idB: T0 }, { idA: "m00001", idB: "m00002" });
    assert.deepEqual(blockCoverageTimes(stubBlock(1, 2), state), { startTs: T0, endTs: T1 });
});

test("blockCoverageTimes: null when any covered id has no stamp (never invent a range)", () => {
    const block = stubBlock(1, 2);
    assert.equal(blockCoverageTimes(block, stubState({ idA: T0 }, { idA: "m00001", idB: "m00002" })), null);
    assert.equal(blockCoverageTimes(block, stubState(undefined, { idA: "m00001", idB: "m00002" })), null);
});

test("blockCoverageTimes: resolved boundary refs extend the covered time window", () => {
    const block = stubBlock(3, 3);
    const state = stubState({ middle: 0, before: -1000, after: T1 }, { middle: "m00003" });
    state.messageRefs.byRef = { m00002: "before", m00005: "after" };
    const before = JSON.stringify({ block, state });
    assert.deepEqual(blockCoverageTimes(block, state), { startTs: -1000, endTs: T1 });
    assert.equal(JSON.stringify({ block, state }), before, "coverage and persisted stamps are read-only");
});

test("blockCoverageTimes: a missing resolved boundary stamp voids the entire range", () => {
    const state = stubState({ middle: T0, after: T1 }, { middle: "m00003" });
    state.messageRefs.byRef = { m00002: "before", m00005: "after" };
    assert.equal(blockCoverageTimes(stubBlock(3, 3), state), null);
});

test("blockCoverageTimes: duplicate ids and boundary aliases read each stamp once", () => {
    const reads: string[] = [];
    const stamps = new Proxy({ first: T1, second: T0 }, {
        get(target, key: string) {
            reads.push(key);
            return target[key as keyof typeof target];
        },
    });
    const state = stubState(stamps, { first: "m00001", second: "m00002" });
    state.messageRefs.byRef = { m00002: "second", m00005: "first" };
    assert.deepEqual(blockCoverageTimes(stubBlock(1, 2), state), { startTs: T0, endTs: T1 });
    assert.deepEqual(reads, ["first", "second"]);
});

test("blockCoverageTimes: unresolved block boundaries do not invalidate known raw coverage", () => {
    const block = { ...stubBlock(1, 1), startRef: "b1", endRef: "b2" };
    assert.deepEqual(blockCoverageTimes(block, stubState({ zero: 0 }, { zero: "m00001" })), { startTs: 0, endTs: 0 });
    // #9062: no recorded interval = covers nothing; the (unparseable) boundary
    // refs cannot resolve either, so the range voids.
    assert.equal(blockCoverageTimes({ ...block, startSeq: undefined, endSeq: undefined }, stubState({ zero: 0 }, { zero: "m00001" })), null);
});

test("blockCoverageTimes: empty coverage can still resolve both raw boundaries", () => {
    const state = stubState({ first: T0, last: T1 });
    state.messageRefs.byRef = { m00002: "first", m00005: "last" };
    assert.deepEqual(blockCoverageTimes(stubBlock(), state), { startTs: T0, endTs: T1 });
});

test("blockCoverageTimes: raw ids that resemble object fields retain their own timestamps", () => {
    const stamps = Object.assign(Object.create(null) as Record<string, number>, { constructor: T0, toString: T1 });
    stamps.__proto__ = 0;
    const byRaw = Object.assign(Object.create(null) as Record<string, string>, { constructor: "m00001", toString: "m00002" });
    byRaw.__proto__ = "m00003";
    assert.deepEqual(blockCoverageTimes(stubBlock(1, 3), stubState(stamps, byRaw)), {
        startTs: 0, endTs: T1,
    });
});
