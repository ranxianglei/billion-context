import assert from "node:assert/strict";
import { test } from "node:test";
import { assignRefs, createCore, createInitialState, defaultConfig, emptyRefMap, type CoreMessage } from "acp-kernel";
import { uncoveredAudit } from "../src/uncovered.ts";

function fixture(islands: number) {
    const all: CoreMessage[] = Array.from({ length: islands * 3 }, (_, index) => ({
        id: `message-${index}`,
        role: index % 3 === 0 ? "user" : "assistant",
        contentType: "text",
        text: `${index} ${"word ".repeat(200)}`,
    }));
    const state = createInitialState();
    state.messageRefs = assignRefs(all, { existing: emptyRefMap(), nextIndex: 0 }).map;
    state.deadRefs = all.filter((_, index) => index % 3 === 2).map(message => state.messageRefs.byRaw[message.id]);
    const messages = all.filter((_, index) => index % 3 !== 2);
    const config = defaultConfig(10_000_000, { preserveRecentMessages: 3, preserveRecentTokens: 0 });
    config.compress.minCompressRange = 200;
    const core = createCore();
    const tokenCount = 500_000;
    const normalRanges = core.processTurn({
        messages, state: structuredClone(state), config, tokenCount, renderTags: "none",
    }).nudge?.compressibleRanges ?? [];
    return { core, messages, state, config, tokenCount, normalRanges };
}

test("fragmented histories preserve uncovered runs and protected mass", () => {
    const input = fixture(200);
    assert.equal(input.normalRanges.length, 199);
    const result = uncoveredAudit(input);
    assert.equal(result.mass.zoneCount, 3);
    assert.equal(result.mass.hardCount, 0);
    assert.deepEqual(result.runs.map(({ startRef, endRef, count }) => ({ startRef, endRef, count })), [
        { startRef: "m00001", endRef: "m00595", count: 397 },
    ]);
});

test("interval membership preserves reordered, reversed, overlapping and duplicate ranges", () => {
    const input = fixture(25);
    const before = structuredClone(input.state);
    const expected = uncoveredAudit(input);
    const ranges = input.normalRanges.flatMap(range => [
        { startRef: range.endRef, endRef: range.startRef },
        { startRef: range.startRef, endRef: range.endRef },
        { startRef: range.startRef, endRef: range.startRef },
    ]).reverse();
    const snapshot = structuredClone(ranges);
    assert.deepEqual(uncoveredAudit({ ...input, normalRanges: ranges }), expected);
    assert.deepEqual(ranges, snapshot);
    assert.deepEqual(input.state, before);
});

test("actionable intervals keep inclusive endpoints without covering neighboring gaps", () => {
    const input = fixture(25);
    const unoffered = uncoveredAudit({ ...input, actionableSpans: [{ startRef: "m00100", endRef: "m00200" }] });
    assert.equal(unoffered.runs.length, 1);
    for (const ref of ["m00001", "m00002", "m00073"]) {
        const result = uncoveredAudit({ ...input, actionableSpans: [{ startRef: ref, endRef: ref }] });
        assert.deepEqual(result.runs, []);
        assert.deepEqual(result.mass, unoffered.mass);
    }
    assert.deepEqual(uncoveredAudit({ ...input, actionableSpans: [{ startRef: "m00003", endRef: "m00003" }] }), unoffered);
});

test("computing both real kernel offers agrees with reusing the normal offer", () => {
    const input = fixture(50);
    assert.deepEqual(uncoveredAudit({ ...input, normalRanges: undefined }), uncoveredAudit(input));
    const empty = { ...input, messages: [], normalRanges: [] };
    assert.deepEqual(uncoveredAudit(empty), {
        runs: [],
        mass: { hardTokens: 0, hardCount: 0, zoneTokens: 0, zoneCount: 0, topCarriers: [] },
    });
});
