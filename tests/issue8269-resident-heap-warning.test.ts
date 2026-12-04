/**
 * #8269: boot-time guard for the resident pool budget vs the proxy's own V8
 * heap. The pool (sessions.residentMaxBytes) is a soft byte target for resident
 * session state; a budget at or above the heap ceiling leaves no headroom for
 * request state, buffers, and the kernel, so the proxy OOMs under load (the DSH
 * desktop incident: 4 GiB budget on a 4 GiB heap, #8257). The warning fires only
 * when the budget exceeds 1/3 of the heap limit, leaving 2/3 for the rest of the
 * process. Gate discipline: both directions asserted — fires when it should,
 * stays silent when it should not.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { residentPoolHeapWarning } from "../src/session.js";

const GIB = 1024 * 1024 * 1024;

test("fires when the budget exceeds 1/3 of the heap limit (DSH desktop shape)", () => {
    // 4 GiB budget on a 4 GiB heap — the incident shape (#8257).
    const warning = residentPoolHeapWarning(4 * GIB, 4 * GIB);
    assert.ok(warning, "warning fires for a 4 GiB budget on a 4 GiB heap");
    assert.match(warning, /residentMaxBytes/, "names the knob");
    assert.match(warning, /#8257/, "cites the incident");
    assert.match(warning, /\/__bili\/memory/, "points at the live headroom endpoint");
});

test("does NOT fire when the budget is within 1/3 of the heap limit", () => {
    // 1 GiB budget on a 4 GiB heap — safe.
    assert.equal(residentPoolHeapWarning(1 * GIB, 4 * GIB), undefined, "1 GiB budget on a 4 GiB heap is safe");
    // Exactly at the threshold (floor of 1/3 of 4 GiB) — safe (<=).
    const atThreshold = Math.floor(4 * GIB / 3);
    assert.equal(residentPoolHeapWarning(atThreshold, 4 * GIB), undefined, "exactly at 1/3 is safe (boundary inclusive)");
});

test("does NOT fire on a large heap even with a large budget", () => {
    // 4 GiB budget on a 12 GiB heap — safe (4 GiB <= 12 GiB/3 = 4 GiB, boundary inclusive).
    assert.equal(residentPoolHeapWarning(4 * GIB, 12 * GIB), undefined, "4 GiB budget on a 12 GiB heap is safe (boundary inclusive)");
});

test("does NOT fire when the heap limit is unknown/invalid", () => {
    assert.equal(residentPoolHeapWarning(4 * GIB, 0), undefined, "zero heap limit is invalid");
    assert.equal(residentPoolHeapWarning(4 * GIB, Number.NaN), undefined, "NaN heap limit is invalid");
    assert.equal(residentPoolHeapWarning(4 * GIB, Number.POSITIVE_INFINITY), undefined, "infinite heap limit is invalid");
});

test("fires just above the threshold", () => {
    // One byte above floor(1/3 of a 4 GiB heap) — fires.
    const justAbove = Math.floor(4 * GIB / 3) + 1;
    assert.ok(residentPoolHeapWarning(justAbove, 4 * GIB), "just above 1/3 fires");
});

test("formats GiB and MiB correctly", () => {
    const warning = residentPoolHeapWarning(4 * GIB, 4 * GIB);
    assert.ok(warning, "warning present");
    assert.match(warning, /4\.0GiB/, "formats the budget in GiB");
    const smallWarning = residentPoolHeapWarning(2 * GIB, 4 * GIB);
    assert.ok(smallWarning, "warning present for 2 GiB on a 4 GiB heap");
    assert.match(smallWarning, /1\.3GiB/, "formats the headroom limit in GiB");
});
