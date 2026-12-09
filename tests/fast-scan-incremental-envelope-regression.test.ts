import assert from "node:assert/strict";
import test from "node:test";
import { fastScanIncrementalEnvelope } from "../src/server/handle.ts";
import { incrementalTurnBodyShape } from "../src/incremental-lane.ts";

test("fastScanIncrementalEnvelope agrees with incrementalTurnBodyShape on valid JSON edge forms (no false negatives)", () => {
    const cases: Array<{ name: string; raw: Buffer }> = [
        {
            name: "scientific notation integer sinceSeq (1e2)",
            raw: Buffer.from('{"conversationId":"conv-sci","sinceSeq":1e2,"messages":[{"role":"user","content":"hi"}]}', "utf8"),
        },
        {
            name: "float-formatted integer sinceSeq (1.0)",
            raw: Buffer.from('{"conversationId":"conv-float","sinceSeq":1.0,"messages":[{"role":"user","content":"hi"}]}', "utf8"),
        },
        {
            name: "unicode-escaped top-level key (\\u0063onversationId)",
            raw: Buffer.from('{"\\u0063onversationId":"conv-uni","sinceSeq":0,"messages":[{"role":"user","content":"hi"}]}', "utf8"),
        },
        {
            name: "duplicate conversationId key where final JSON value is non-empty",
            raw: Buffer.from('{"conversationId":"","conversationId":"conv-dup","sinceSeq":0,"messages":[{"role":"user","content":"hi"}]}', "utf8"),
        },
    ];

    for (const { name, raw } of cases) {
        assert.equal(incrementalTurnBodyShape(raw), true, `${name}: oracle incrementalTurnBodyShape should be true`);
        const verdict = fastScanIncrementalEnvelope(raw);
        assert.notEqual(
            verdict,
            "no",
            `${name}: fastScanIncrementalEnvelope must return "yes" or "ambiguous" (never "no") when incrementalTurnBodyShape is true`,
        );
    }
});
