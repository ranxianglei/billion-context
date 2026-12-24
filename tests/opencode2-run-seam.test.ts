// #8732 opencode2 native review lane — the id-seam fix, end to end at the
// unit/integration level. Two mechanisms are under test here:
//
// 1. RUN semantics (src/msgid-pin.ts + src/server/envelope.ts): one opencode
//    assistant message fans out across several responses-wire items
//    (reasoning / message / function_call×N / function_call_output×M). The
//    prover stamps every item of the step with the step's host id, so the
//    envelope declares ELEMENTS as adjacent-equal RUNS of ids. Validation is
//    run-aware (per-entry format rules + per-DISTINCT-run uniqueness; "" stays
//    an idless per-entry singleton); pinning runs part ordinals continuously
//    across a run's groups, so every core of one host message records under
//    the host msgid with partNum 0..k (the Path A split-element model the
//    ledger, the structural-key diff and the freeze all already speak).
//
// 2. REPLY-TIME recording (src/server/egress-lane-io.ts): host sessions skip
//    recordEgressReply (a "" reply row would collide with the idless
//    sentinel), so the reply used to enter the flow only on the NEXT
//    request's resend — after the lane's 1.5s reply check and after R6's
//    final-turn expectation. The plugin now observes session.step.ended
//    (assistantMessageID + responseId) and reports it; the stashed reply
//    cores are recorded under the HOST message id the moment the report
//    lands, stamped with citation tags (R5) and partNum ordinals that the
//    next request's resend re-pins identically (structural-key convergence).
import test from "node:test";
import assert from "node:assert/strict";

import type { BiliMessage } from "acp-kernel/wire";
import {
    runsOfIds, hasIdRuns, validateRunIds, validateWireMsgIds,
    wirePinGroups, applyWireMsgIdPin, renderCoreId,
} from "../src/msgid-pin.ts";
// #8856: the citation stamper tests moved — stampEgressCitations (the
// serve-time stamper) is retired; the record-time stamper
// (stampEgressOpCitations / assertEgressCitationInvariant) is pinned by
// tests/egress-acp-tag-8856.test.ts.

process.env.BILI_PERSIST_ZSTD = "0";
// KDD #25: force the full table set so UnifiedStore.open creates the egress
// tables regardless of the host's rollout.
process.env.BILI_TEST_FORCE_FULL_DDL = "1";


// ── 1. run semantics: pure units ────────────────────────────────────────────

test("runsOfIds: adjacent equal NON-EMPTY ids merge into one run; \"\" is always a singleton", () => {
    assert.deepEqual(runsOfIds(["U", "A", "A", "A", "", "", "B"]), [
        { id: "U", from: 0, to: 0 },
        { id: "A", from: 1, to: 3 },
        { id: "", from: 4, to: 4 },
        { id: "", from: 5, to: 5 },
        { id: "B", from: 6, to: 6 },
    ]);
    assert.deepEqual(runsOfIds([]), []);
    assert.deepEqual(runsOfIds(["only"]), [{ id: "only", from: 0, to: 0 }]);
});

test("hasIdRuns: only multi-item adjacent repeats are runs", () => {
    assert.equal(hasIdRuns(["U", "A", "A", "B"]), true);
    assert.equal(hasIdRuns(["U", "A", "B", "C"]), false);
    // adjacent "" repeats are NOT a run (idless singletons never merge)
    assert.equal(hasIdRuns(["", ""]), false);
    assert.equal(hasIdRuns(["", "A", "A"]), true);
});

test("validateRunIds: uniqueness applies per DISTINCT run; per-entry format rules stand", () => {
    // one run per host message is the whole point
    assert.equal(validateRunIds(["U", "A", "A", "A"], true).ok, true);
    assert.equal(validateRunIds(["U", "A", "B", "B"], true).ok, true);
    // non-adjacent repeats = two distinct runs of the same id → duplicate
    const dup = validateRunIds(["A", "B", "A"], true);
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.equal(dup.reason, "duplicate");
    // "" rides only with allowEmpty; repeats of "" never merge and never dup
    assert.equal(validateRunIds(["", ""], true).ok, true);
    assert.equal(validateRunIds(["", ""], false).ok, false);
    // entry rules unchanged under the run form
    assert.equal(validateRunIds(["acp_summary_x"], true).ok, false);
    assert.equal(validateRunIds(["x1"], true).ok, false);
    assert.equal(validateRunIds(["a b"], true).ok, false);
    assert.equal(validateRunIds(["x".repeat(513)], true).ok, false);
    assert.equal(validateRunIds([42], true).ok, false);
    assert.equal(validateRunIds("nope", true).ok, false);
});

test("validateWireMsgIds: runs opt-in; without it the legacy per-entry duplicate rejection is UNCHANGED", () => {
    const msgs = [
        { id: "d0", role: "user", contentType: "text", text: "a", wireIndex: 0 },
        { id: "d1", role: "assistant", contentType: "text", text: "b", wireIndex: 1 },
        { id: "d2", role: "assistant", contentType: "tool-call", text: "{}", toolCallId: "tc1", wireIndex: 2 },
        { id: "d3", role: "tool", contentType: "tool-result", text: "c", toolCallId: "tc1", wireIndex: 3 },
    ] as unknown as BiliMessage[];
    const g = wirePinGroups(msgs)!;
    assert.equal(g.size, 4);
    // legacy form: adjacent duplicates rejected (strict lanes keep their rule)
    assert.equal(validateWireMsgIds(["U", "A", "A", "B"], g, true).ok, false);
    // run form: same list validates (A is one run spanning items 1-2)
    assert.equal(validateWireMsgIds(["U", "A", "A", "B"], g, true, { runs: true }).ok, true);
    // length stays ITEM-granular under the run form
    assert.equal(validateWireMsgIds(["U", "A", "A"], g, true, { runs: true }).ok, false);
    // entry rules stand under the run form
    assert.equal(validateWireMsgIds(["U", "A", "A", "h 1"], g, true, { runs: true }).ok, false);
    assert.equal(validateWireMsgIds(["U", "A", "A", "A", "B"], g, true, { runs: true }).ok, false, "length");
    // non-adjacent repeats still duplicate
    assert.equal(validateWireMsgIds(["A", "B", "C", "A"], g, true, { runs: true }).ok, false);
});

test("applyWireMsgIdPin: a run's part ordinals run continuously across its groups", () => {
    // group at wireIndex 1 splits into 2 cores; the run "A" spans groups 1-2
    const msgs = [
        { id: "d0", role: "user", contentType: "text", text: "a", wireIndex: 0 },
        { id: "d1", role: "assistant", contentType: "text", text: "b", wireIndex: 1 },
        { id: "d2", role: "assistant", contentType: "tool-call", text: "{}", toolCallId: "tc1", wireIndex: 1 },
        { id: "d3", role: "tool", contentType: "tool-result", text: "c", toolCallId: "tc1", wireIndex: 2 },
    ] as unknown as BiliMessage[];
    const g = wirePinGroups(msgs)!;
    assert.equal(g.split, true);
    // run-form ids: U is its own element; A fans across the split item AND the
    // next item (fo of the same assistant step) → one element, ordinals 0..2
    const v = validateWireMsgIds(["U", "A", "A"], g, true, { runs: true });
    assert.ok(v.ok);
    assert.deepEqual(applyWireMsgIdPin(msgs, g, v.ids).map((m) => m.id), ["U", "A", "A#p1", "A#p2"]);
    // run-free input is byte-identical to the legacy per-group pos pin
    const v2 = validateWireMsgIds(["U", "B", "C"], g, true);
    assert.ok(v2.ok);
    assert.deepEqual(applyWireMsgIdPin(msgs, g, v2.ids).map((m) => m.id), ["U", "B", "B#p1", "C"]);
    // "" entries stay singletons under the run form (idless lanes untouched)
    const v3 = validateWireMsgIds(["U", "A", ""], g, true, { runs: true });
    assert.ok(v3.ok);
    assert.deepEqual(applyWireMsgIdPin(msgs, g, v3.ids).map((m) => m.id), ["U", "A", "A#p1", ""]);
});

// ── 2. legacy positional pin (the non-eg mechanism, #8804 item 3) ────────────


// ── 3. citation stamper (R5) — MOVED ─────────────────────────────────────────
// #8856: stampEgressCitations (the serve-time stamper these two tests pinned)
// is retired — the tag is minted at record time (stampEgressOpCitations) and
// pinned by tests/egress-acp-tag-8856.test.ts (req/res rows tagged with their
// own rid, idempotency, foreign-tag survival, the owner's two assertions).
