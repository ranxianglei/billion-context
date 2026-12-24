import test from "node:test";
import assert from "node:assert/strict";
import { egressSpliceKernelView, egressRecordIncrement } from "../src/server/egress-lane-io.ts";

// renderMsgs = [seed(4), tail(2)]; egTailFrom = 4. The kernel emitted the tail
// (tu, ta); the seed is [r1, c1, t1, u1].
const renderMsgs = [
    { id: "r1", role: "assistant", contentType: "reasoning", text: "x".repeat(3000) } as any,
    { id: "c1", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "call_1" } as any,
    { id: "t1", role: "tool", contentType: "tool-result", toolCallId: "call_1", text: "ok" } as any,
    { id: "u1", role: "user", contentType: "text", text: "round closed" } as any,
    { id: "tu", role: "user", contentType: "text", text: "tail-user" } as any,
    { id: "ta", role: "assistant", contentType: "text", text: "tail-asst" } as any,
];
const egTailFrom = 4;
const turnMessages = [renderMsgs[4], renderMsgs[5]] as any;

test("#9176: a dropped SEED message shifts the tail — egressRecordIncrement keeps the FULL tail", () => {
    const kernelView = egressSpliceKernelView(renderMsgs, egTailFrom, true, turnMessages);
    // A transform deletes a SEED message (r1) — e.g. the #651 reasoning drop retiring a
    // closed-compress round's oversized reasoning — shifting the tail one slot left.
    const dropped = kernelView.filter((m) => m.id !== "r1");
    assert.equal(dropped.length, 5, "the seed lost r1");

    // The stale pre-transform boundary under-records: .slice(egTailFrom) starts one slot
    // too late and drops the first tail row ('tu').
    const stale = (dropped as any[]).slice(egTailFrom).map((m) => m.id);
    assert.deepEqual(stale, ["ta"], "demonstrates the bug: the stale boundary drops 'tu'");

    // The id-based increment locates the tail's real position and keeps it whole.
    const recorded = egressRecordIncrement(dropped as any[], turnMessages, true).map((m) => m.id);
    assert.deepEqual(recorded, ["tu", "ta"], "the increment must capture the FULL kernel tail");
});

test("#9176: the full (non-incremental) path returns the view untouched", () => {
    const view = [{ id: "a" }, { id: "b" }] as any[];
    assert.equal(egressRecordIncrement(view, [], false), view, "non-incremental books the whole view");
});

test("#9176: with no seed deletion the boundary equals egTailFrom (zero behaviour change)", () => {
    const recorded = egressRecordIncrement(renderMsgs.slice() as any[], turnMessages, true).map((m) => m.id);
    assert.deepEqual(recorded, ["tu", "ta"]);
    assert.equal((renderMsgs as any[]).findIndex((m) => m.id === "tu"), egTailFrom);
});

test("#9176: a tail fully transformed away yields an empty increment", () => {
    const view = [{ id: "s1" }, { id: "s2" }] as any[];
    assert.deepEqual(egressRecordIncrement(view, turnMessages, true), [], "no tail id present — nothing new to book");
});
