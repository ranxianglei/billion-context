// #7439 follow-up (cross-lane model/protocol switching): WIRE-granularity
// pinning. The host stamps one id per WIRE message element (the pi-ai
// walkers prove element⇄host-message pairing); the kernel splits one
// element into N cores (agentic text+tool_calls, multi-part user). The
// server therefore pins per-element: group cores by their kernel-stamped
// wireIndex, head core takes the host id, siblings get deterministic
// derived ids (`<head>#p<k>`).
//
// Direction asserts (#3617): every accept shape pins exactly its ids;
// every reject class degrades (returns null / !ok) and never pins
// partially.
import { test } from "node:test";
import assert from "node:assert/strict";
import { wirePinGroups, validateWireMsgIds, validateMsgIds, applyWireMsgIdPin, elementShapes, toolGroupDupePositions } from "../src/msgid-pin.js";
import type { BiliMessage } from "acp-kernel/wire";

const core = (id: string, wireIndex: number, extra: Partial<BiliMessage> = {}): BiliMessage =>
    ({ id, role: "user", contentType: "text", text: `t-${id}`, wireIndex, ...extra }) as BiliMessage;

/** 3 wire elements → 5 cores: element 1 splits into [text, tool_call]. */
const splitMsgs = (): BiliMessage[] => [
    core("d0", 0),
    core("d1", 1, { role: "assistant", contentType: "text", text: "a0" }),
    core("d2", 1, { role: "assistant", contentType: "tool-call", text: '{"x":1}', toolCallId: "tc1", toolName: "f" }),
    core("d3", 2, { contentType: "tool-result", toolCallId: "tc1", text: "t0" }),
];

test("wirePinGroups: split element detected, groups in core order", () => {
    const g = wirePinGroups(splitMsgs());
    assert.ok(g);
    assert.equal(g.min, 0);
    assert.equal(g.size, 3);
    assert.equal(g.split, true);
    assert.deepEqual([...g.groups.get(1)!], [1, 2]);
});

test("wirePinGroups: lead hoist — min > 0 is legal (openai/responses hoist the leading system run out of the fold space)", () => {
    const g = wirePinGroups([core("d0", 1), core("d1", 2), core("d2", 2)]);
    assert.ok(g);
    assert.equal(g.min, 1);
    assert.equal(g.size, 2);
    assert.equal(g.split, true);
});

test("wirePinGroups: all-1:1 → split=false (the legacy per-core form)", () => {
    const g = wirePinGroups([core("d0", 0), core("d1", 1)]);
    assert.ok(g);
    assert.equal(g.split, false);
    assert.equal(g.size, 2);
});

test("wirePinGroups: null on orphan index / missing wireIndex / empty", () => {
    assert.equal(wirePinGroups([core("d0", 0), core("d1", 2)]), null); // gap at 1 — vanished element
    const nowire = [{ id: "x", role: "user", contentType: "text", text: "t" }] as BiliMessage[];
    assert.equal(wirePinGroups(nowire), null);
    assert.equal(wirePinGroups([]), null);
});

test("validateWireMsgIds: expects the WIRE count (3), not the core count (5)", () => {
    const g = wirePinGroups(splitMsgs())!;
    assert.equal(validateWireMsgIds(["h0", "h1", "h2"], g).ok, true);
    const v = validateWireMsgIds(["h0", "h1"], g);
    assert.equal(v.ok, false);
    if (!v.ok) assert.equal(v.reason, "length-mismatch");
    assert.equal(validateWireMsgIds(["h0", "h1", "h2", "h3"], g).ok, false);
    assert.equal(validateWireMsgIds("nope", g).ok, false);
});

test("validateWireMsgIds: entry rules at parity with the per-core path (empty / oversize / whitespace / reserved / dup)", () => {
    const g = wirePinGroups(splitMsgs())!;
    for (const bad of [[], ["h0", "", "h2"], ["h0", "x".repeat(513), "h2"], ["h 0", "h1", "h2"], ["acp_summary_a", "h1", "h2"], ["h0", "h0", "h2"]]) {
        const v = validateWireMsgIds(bad, g);
        assert.equal(v.ok, false, JSON.stringify(bad));
    }
});

test("validateWireMsgIds: allowEmpty (the envelope lane, §14) lets \"\" ride; every other entry rule still holds", () => {
    const g = wirePinGroups(splitMsgs())!;
    // the f93c3ad94 shape: a split element mid-conversation, the id-less
    // tool-result element riding as "" — the strict default rejected the
    // WHOLE pin (bad-entry) and the turn degraded to content-derived h_.
    const v = validateWireMsgIds(["h0", "h1", ""], g, true);
    assert.equal(v.ok, true);
    // "" repeats are fine — the empty slot skips the dup/prefix checks
    assert.equal(validateWireMsgIds(["h0", "", ""], g, true).ok, true);
    // non-empty entry rules are unchanged under allowEmpty
    for (const bad of [["h0", "x".repeat(513), ""], ["h 0", "h1", ""], ["acp_summary_a", "", ""], ["h0", "h0", ""], ["h0", "h1"]]) {
        assert.equal(validateWireMsgIds(bad, g, true).ok, false, JSON.stringify(bad));
    }
    // the legacy default (strict lanes) still rejects ""
    assert.equal(validateWireMsgIds(["h0", "", "h2"], g).ok, false);
});

test("applyWireMsgIdPin: an allowEmpty \"\" element rides as \"\" (recorded under the dispatched rid)", () => {
    const g = wirePinGroups(splitMsgs())!;
    const v = validateWireMsgIds(["h0", "h1", ""], g, true);
    assert.ok(v.ok);
    // the split element keeps its host id (+ #p1 sibling); the id-less
    // tool-result element's core stays "" — §14 records it under its rid.
    const pinned = applyWireMsgIdPin(splitMsgs(), g, v.ids);
    assert.deepEqual(pinned.map((m) => m.id), ["h0", "h1", "h1#p1", ""]);
});

test("applyWireMsgIdPin: head takes the host id, siblings get deterministic #pN", () => {
    const g = wirePinGroups(splitMsgs())!;
    const v = validateWireMsgIds(["h0", "h1", "h2"], g);
    assert.ok(v.ok);
    const pinned = applyWireMsgIdPin(splitMsgs(), g, v.ids);
    assert.deepEqual(pinned.map((m) => m.id), ["h0", "h1", "h1#p1", "h2"]);
    // pinning copies — the source messages keep their derived ids
    assert.equal((splitMsgs()[2] as BiliMessage).id, "d2");
});

test("applyWireMsgIdPin: lead-hoisted range maps ids[i] to wireIndex min+i", () => {
    const msgs = [core("d0", 1), core("d1", 2), core("d2", 2)];
    const g = wirePinGroups(msgs)!;
    const v = validateWireMsgIds(["a", "b"], g);
    assert.ok(v.ok);
    assert.deepEqual(applyWireMsgIdPin(msgs, g, v.ids).map((m) => m.id), ["a", "b", "b#p1"]);
});

// ── #8696 follow-up: whole-tool-group duplicate recognition. The client lets
// a tool-result message reuse the issuing assistant's msgid, so one logical
// tool group declares the SAME id on consecutive elements. validateIdEntries
// must let THAT run through (it is not an identity collision) while every
// other duplicate stays the fault.

/** 3 elements, no split: user / assistant(tool-call tc1) / tool-result(tc1). */
const groupMsgs = (): BiliMessage[] => [
    core("m0", 0, { role: "user", contentType: "text" }),
    core("m1", 1, { role: "assistant", contentType: "tool-call", toolCallId: "tc1", toolName: "f", text: '{"x":1}' }),
    core("m2", 2, { role: "tool", contentType: "tool-result", toolCallId: "tc1", text: "result" }),
];

test("elementShapes: an assistant tool-call element DECLARES its call id; a tool-result element ANSWERS it", () => {
    const shapes = elementShapes(groupMsgs(), null);
    assert.equal(shapes.length, 3);
    assert.equal(shapes[0]!.callIds.size, 0);
    assert.equal(shapes[0]!.resultCallId, null);
    assert.ok(shapes[1]!.callIds.has("tc1"));
    assert.equal(shapes[1]!.resultCallId, null);
    assert.equal(shapes[2]!.resultCallId, "tc1");
    assert.equal(shapes[2]!.callIds.size, 0);
});

test("toolGroupDupePositions: the assistant+tool-result run sharing one msgid is allowed", () => {
    const ids = ["msg_u", "msg_a", "msg_a"]; // element 1 (assistant) + 2 (tool result) share msg_a
    const allowed = toolGroupDupePositions(ids, elementShapes(groupMsgs(), null));
    assert.deepEqual([...allowed].sort(), [1, 2]);
});

test("toolGroupDupePositions: a duplicate that is NOT a proven tool group stays a fault", () => {
    const shapes = elementShapes(groupMsgs(), null);
    // head does not DECLARE the call the follower answers (tc2 ∉ {})
    const wrongCall = [
        core("m0", 0, { role: "user", contentType: "text" }),
        core("m1", 1, { role: "assistant", contentType: "tool-call", toolCallId: "tc1", toolName: "f" }),
        core("m2", 2, { role: "tool", contentType: "tool-result", toolCallId: "tc2", text: "r" }),
    ];
    assert.equal(toolGroupDupePositions(["msg_u", "msg_a", "msg_a"], elementShapes(wrongCall, null)).size, 0);
    // two user messages sharing an id — no tool structure at all (the #8098 /
    // identity-tables collision the relaxation must NOT touch)
    const twoUsers = [
        core("m0", 0, { role: "user", contentType: "text" }),
        core("m1", 1, { role: "user", contentType: "text" }),
    ];
    assert.equal(toolGroupDupePositions(["msg_x", "msg_x"], elementShapes(twoUsers, null)).size, 0);
    // a lone (length-1) repeat is not a run
    assert.equal(toolGroupDupePositions(["msg_u", "msg_a"], elementShapes(groupMsgs(), null)).size, 0);
});

test("validateMsgIds: a legal tool-group duplicate passes; a non-group duplicate still rejects", () => {
    const shapes = elementShapes(groupMsgs(), null);
    const groupAllowed = toolGroupDupePositions(["msg_u", "msg_a", "msg_a"], shapes);
    const ok = validateMsgIds(["msg_u", "msg_a", "msg_a"], 3, false, groupAllowed);
    assert.equal(ok.ok, true);
    // the SAME ids without the group allowance → duplicate (protection intact)
    const bad = validateMsgIds(["msg_u", "msg_a", "msg_a"], 3, false, undefined);
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.reason, "duplicate");
    // a non-group duplicate is rejected even WITH a (mismatched) allowance set
    const twoUsers = [
        core("m0", 0, { role: "user", contentType: "text" }),
        core("m1", 1, { role: "user", contentType: "text" }),
    ];
    const notAllowed = toolGroupDupePositions(["msg_x", "msg_x"], elementShapes(twoUsers, null));
    const bad2 = validateMsgIds(["msg_x", "msg_x"], 2, false, notAllowed);
    assert.equal(bad2.ok, false);
});

test("validateWireMsgIds: a split assistant + its tool result sharing one msgid pins (wire form)", () => {
    // element 1 (assistant) splits into [text, tool-call]; element 2 is the
    // tool result. The assistant element DECLARES tc1 across its split cores;
    // the result element ANSWERS tc1. Both wire elements carry msg_a.
    const msgs: BiliMessage[] = [
        core("m0", 0, { role: "user", contentType: "text" }),
        core("m1", 1, { role: "assistant", contentType: "text", text: "thinking" }),
        core("m2", 1, { role: "assistant", contentType: "tool-call", toolCallId: "tc1", toolName: "f", text: '{"x":1}' }),
        core("m3", 2, { role: "tool", contentType: "tool-result", toolCallId: "tc1", text: "result" }),
    ];
    const g = wirePinGroups(msgs)!;
    assert.equal(g.split, true);
    assert.equal(g.size, 3); // 3 wire elements
    const shapes = elementShapes(msgs, g);
    assert.ok(shapes[1]!.callIds.has("tc1"), "the split assistant element still declares tc1 across its cores");
    const groupAllowed = toolGroupDupePositions(["msg_u", "msg_a", "msg_a"], shapes);
    const ok = validateWireMsgIds(["msg_u", "msg_a", "msg_a"], g, false, groupAllowed);
    assert.equal(ok.ok, true);
    // without the allowance the same wire ids are the duplicate fault
    assert.equal(validateWireMsgIds(["msg_u", "msg_a", "msg_a"], g, false, undefined).ok, false);
});
