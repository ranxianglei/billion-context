import assert from "node:assert/strict";
import test from "node:test";

import { coalesceAdjacentRanges } from "../src/preflight.ts";

// #8002: the preflight walk coalesces CONSECUTIVE nominations into one
// summarization call. A summary call costs about the same wall clock whether it
// folds 3K or 64K tokens (#2682), while the pass budget is a CALL count, so on a
// many-short-messages history one call per 2-3K range reclaims a fraction of the
// deficit (measured: 32 calls, 81.8K of a 394K deficit, then "still over
// window"). These pins hold the merge contract the walk relies on.

const r = (startRef: string, endRef: string, tokens: number) => ({ startRef, endRef, tokens });

test("merges consecutive nominations while the accumulated mass fits the cap", () => {
    const ordered = [r("m00010", "m00012", 3_000), r("m00013", "m00015", 3_000), r("m00016", "m00018", 3_000)];
    const out = coalesceAdjacentRanges(ordered, 0, 9_000);
    assert.equal(out.endIndex, 2);
    assert.equal(out.tokens, 9_000);
});

test("stops before a nomination whose mass would exceed the cap", () => {
    const ordered = [r("m00010", "m00012", 3_000), r("m00013", "m00020", 8_000), r("m00021", "m00022", 1_000)];
    const out = coalesceAdjacentRanges(ordered, 0, 9_000);
    assert.equal(out.endIndex, 0, "the 8K nomination must not be pulled in");
    assert.equal(out.tokens, 3_000);
});

test("stops at a ref gap — an unfolded hole must stay unfolded", () => {
    const ordered = [r("m00010", "m00012", 3_000), r("m00014", "m00016", 3_000)];
    const out = coalesceAdjacentRanges(ordered, 0, 60_000);
    assert.equal(out.endIndex, 0, "m00013 is not nominated, so m00014.. must not ride along");
});

test("never merges across a dispatch-tier boundary (#2682)", () => {
    const ordered = [r("m00010", "m00012", 3_000), r("m00013", "m00015", 3_000)];
    const out = coalesceAdjacentRanges(ordered, 0, 60_000, { sameTier: () => false });
    assert.equal(out.endIndex, 0);
    assert.equal(out.tokens, 3_000);
});

test("a skipped nomination ends the merge (the walk will not summarize it)", () => {
    const ordered = [r("m00010", "m00012", 3_000), r("m00013", "m00015", 3_000), r("m00016", "m00018", 3_000)];
    const out = coalesceAdjacentRanges(ordered, 0, 60_000, {
        skip: (x) => x.startRef === "m00016",
    });
    assert.equal(out.endIndex, 1, "the skipped tail is not absorbed");
});

test("a non-positive cap disables merging", () => {
    const ordered = [r("m00010", "m00012", 3_000), r("m00013", "m00015", 3_000)];
    assert.equal(coalesceAdjacentRanges(ordered, 0, 0).endIndex, 0);
});

test("a lone nomination is returned untouched", () => {
    const out = coalesceAdjacentRanges([r("m00010", "m00012", 3_000)], 0, 60_000);
    assert.equal(out.endIndex, 0);
    assert.equal(out.tokens, 3_000);
});
