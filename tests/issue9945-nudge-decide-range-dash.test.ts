// #9945: the decision prompt renders spans with an en dash (U+2013), so the
// parser must accept the range shape the model actually sees. ASCII hyphen
// stays canonical; en/em dash normalize to it. Malformed ranges still fail.
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildDecisionPrompt, parseDecision, resolveDecisionRange } from "../src/nudge-decide.ts";
import type { CompressibleRange } from "acp-kernel";

const RANGES: CompressibleRange[] = [
    { startRef: "m00010", endRef: "m00020", count: 11, tokens: 12000, toolPct: 80, textPct: 20 },
];

test("model-visible prompt span line is pinned (en dash) and its range parses", () => {
    const q = buildDecisionPrompt(RANGES);
    const spanLine = "  m00010\u2013m00020  11 msgs  12.0K [tool 80% | text 20%]";
    assert.ok(q.includes(spanLine), "prompt must keep the exact model-visible span line");
    const out = parseDecision('{"compress": true, "range": "m00010\u2013m00020"}');
    assert.equal(out.kind, "yes");
    assert.equal(out.kind === "yes" ? out.range : "", "m00010-m00020");
});

test("ASCII hyphen and en/em dash ranges all parse", () => {
    for (const dash of ["-", "\u2013", "\u2014"]) {
        const out = parseDecision(`{"compress": true, "range": "m00010${dash}m00020"}`);
        assert.equal(out.kind, "yes");
        assert.equal(out.kind === "yes" ? out.range : "", "m00010-m00020");
    }
});

test("malformed ranges still fail", () => {
    for (const bad of ["m10-m20", "m00010 m00020", "m00010--m00020", "x00010-m00020", "m00010-m020"]) {
        const out = parseDecision(`{"compress": true, "range": "${bad}"}`);
        assert.equal(out.kind, "failed", `expected failed for ${bad}`);
        assert.equal(out.kind === "failed" ? out.detail : "", "malformed range");
    }
});

test("en dash range resolves against the live view", () => {
    assert.deepEqual(resolveDecisionRange({ range: "m00015\u2013m00020" }, RANGES), {
        startRef: "m00010",
        endRef: "m00020",
    });
});
