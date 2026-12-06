// #8030: preflight fold summaries fabricated tool calls that never happened.
// Two host-side mechanisms fixed here and pinned:
//
// (A) Structure-aware truncation — truncateSummaryToLimit used to cut at a bare
//     \n, which could split a part (e.g. a tool-call's multi-line JSON) mid-
//     brace, leaving a half-object that read like a real (but truncated) call.
//     It now cuts at a paragraph boundary (\n\n) first — a part is one \n\n-
//     delimited section, so a paragraph cut keeps it intact — falling back to
//     \n, then the raw cap.
//
// (B) Faithfulness clause — the tier-1 fold TASK gained an explicit
//     FAITHFULNESS rule: the segment is the actual transcript, lines labeled
//     [assistant tool-call X] are commands that were executed, and the model
//     must never invent / reorder / "complete" a call the segment lacks.
//     (The permanent doctrine line in the kernel default prompt is separately
//     gated on owner approval.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { truncateSummaryToLimit, preflightTier1Task } from "../src/preflight.ts";

// ---- (A) structure-aware truncation -------------------------------------

// A realistic part layout: [label]\n<json>\n\n[label]\n<result>. The first
// part's JSON is multi-line, so a bare-\n cut landing inside it would split
// the JSON mid-brace.
const part1 = "[assistant tool-call Bash]";
const part2 = "{\n  \"command\": \"ls -la\"\n}";
const part3 = "[tool result Bash]\ntotal 42";
const CONTENT = `${part1}\n\n${part2}\n\n${part3}`;

test("#8030 A: truncation cuts at the paragraph boundary, keeping the multi-line JSON intact (not split mid-brace)", () => {
    // room = 40 lands inside part2's JSON (between its internal \n's). The
    // \n\n before part2 is at index 26, so the paragraph cut drops part2
    // whole instead of slicing it.
    const out = truncateSummaryToLimit(CONTENT, 52, 5);
    assert.ok(out !== null, "a usable truncation exists");
    assert.equal(out, `${part1}\n[truncated]`, "first part kept whole, JSON part dropped intact");
    assert.ok(!out!.includes("{"), "no JSON brace leaked into the truncated output");
    assert.ok(!out!.includes("command"), "the JSON body is not partially present");
});

test("#8030 A: falls back to a \\n cut when no \\n\\n is in range", () => {
    const content = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj"; // no paragraph breaks
    const out = truncateSummaryToLimit(content, 18, 5);
    assert.ok(out !== null);
    assert.equal(out, "a\nb\nc\n[truncated]", "cut at the last \\n in range");
    assert.ok(out!.length <= 18);
});

test("#8030 A: text that already fits is returned unchanged", () => {
    assert.equal(truncateSummaryToLimit("short", 100, 5), "short");
});

test("#8030 A: returns null when the truncation would fall below the minimum", () => {
    // A single long line, no breaks: the raw-cap cut yields a trimmed result
    // shorter than minChars, so the caller keeps the discard.
    const content = "a".repeat(40);
    assert.equal(truncateSummaryToLimit(content, 20, 25), null);
});

// ---- (B) faithfulness clause in the tier-1 fold TASK ---------------------

test("#8030 B: the tier-1 TASK carries the FAITHFULNESS clause naming tool-calls as executed", () => {
    const task = preflightTier1Task("m00100", "m00150");
    assert.ok(task.startsWith("\n\nTASK:"), "TASK framing preserved");
    assert.ok(task.includes("FAITHFULNESS:"), "faithfulness clause present");
    assert.ok(task.includes("commands that were executed"), "provenance: tool-call lines are executed commands");
    assert.ok(task.includes("never invent, reorder"), "anti-fabrication instruction present");
    assert.ok(task.includes("m00100") && task.includes("m00150"), "range refs carried through");
});

test("#8030 B: the FAITHFULNESS clause is independent of the length budget", () => {
    const noBudget = preflightTier1Task("m00100", "m00150");
    const withBudget = preflightTier1Task("m00100", "m00150", 4000);
    assert.ok(noBudget.includes("FAITHFULNESS:"), "clause present without a budget");
    assert.ok(withBudget.includes("FAITHFULNESS:"), "clause present with a budget");
    assert.ok(!noBudget.includes("LENGTH BUDGET:"), "no budget clause when budget is undefined");
    assert.ok(withBudget.includes("LENGTH BUDGET:"), "budget clause present when budget is set");
});
