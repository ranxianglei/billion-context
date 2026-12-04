// #8159: protection is ELEMENT-granular, not row-granular. Coverage is judged
// per base id (prune.ts baseIdOf/isCovered), so folding ANY sibling of a
// protected row (another #pN part of the same message) re-covers the
// protected row's base and prunes the WHOLE element from the rendered view —
// the #8152 incident: a protected head of a 7-row element vanished while its
// tool-call parts folded, and the receipt still promised "stays visible".
// The fix: a protected row keeps its whole element visible (an element folds
// whole or not at all) — the carve removes element-mates from coverage, and
// the #3953 truncation cuts at the element's start instead of splitting it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { defaultConfig } from "../src/config.js";
import { prune } from "../src/prune.js";
import type { CoreMessage } from "../src/types.js";

const SUMMARY =
  "A long enough summary body to satisfy the minimum summary length gate of fifty characters.";

function user(id: string, text = "u"): CoreMessage {
  return { id, role: "user", contentType: "text", text: `${text}-${id} ` + "x".repeat(200) };
}
function asst(id: string, text = "a"): CoreMessage {
  return { id, role: "assistant", contentType: "text", text: `${text}-${id} ` + "y".repeat(200) };
}
function reasoning(id: string): CoreMessage {
  return { id, role: "assistant", contentType: "reasoning", text: `think-${id} ` + "t".repeat(400) };
}
function toolCall(id: string, callId: string, toolName = "bash"): CoreMessage {
  return { id, role: "assistant", contentType: "tool-call", toolName, toolCallId: callId, text: `call-${callId}` };
}
function toolResult(id: string, callId: string, toolName = "bash"): CoreMessage {
  return { id, role: "user", contentType: "tool-result", toolName, toolCallId: callId, text: `result-${callId} ` + "r".repeat(200) };
}

function setup(messages: CoreMessage[]): {
  core: ReturnType<typeof createCore>;
  state: ReturnType<typeof createInitialState>;
  messages: CoreMessage[];
} {
  const core = createCore();
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  return { core, state, messages };
}

function apply(
  core: ReturnType<typeof createCore>,
  state: ReturnType<typeof createInitialState>,
  messages: CoreMessage[],
  protectedRefs: string[],
  startRef: string,
  endRef: string,
) {
  // These tests assert coverage/warning semantics on tiny fixtures; lower the
  // content-size gate (default minCompressRange is 5000 chars) so the fold is
  // not rejected before the projection under test ever runs.
  const config = defaultConfig(200000, { preserveRecentMessages: 0, preserveRecentTokens: 0 });
  config.compress = { ...config.compress, minCompressRange: 100, minSummaryLength: 10 };
  return core.applyCompression({
    ranges: [{ startRef, endRef, summary: SUMMARY }],
    messages,
    state,
    config,
    protectedMessageIds: new Set(protectedRefs),
  });
}

test("#8159: protected head keeps its whole element visible — parts stay out of the fold (#8152 shape)", () => {
  // Incident shape: e (reasoning head) + e#p1/e#p2 (tool calls) + r1/r2 (their
  // results). The head is protected; the fold range starts at the FIRST PART
  // (the reasoning adjustment then draws the head into the unit, exactly as in
  // the incident).
  const messages = [
    user("u0"),
    asst("a0"),
    reasoning("e"), // m00003 — PROTECTED
    toolCall("e#p1", "c1"), // m00004
    toolCall("e#p2", "c2"), // m00005
    toolResult("r1", "c1"), // m00006
    toolResult("r2", "c2"), // m00007
    asst("a1"), // m00008
  ];
  const { core, state, messages: msgs } = setup(messages, ["m00003"]);
  const result = apply(core, state, msgs, ["m00003"], "m00004", "m00008");

  assert.equal(result.result.blocksCreated, 1);
  const block = result.state.blocks.find((b) => b.active)!;
  // The whole element (head + both parts) stays out of coverage; the results
  // are stranded with their visible calls by the #684 integrity gate, so the
  // block ends up covering only a1.
  assert.deepEqual(
    block.effectiveMessageIds,
    ["a1"],
    "protected element's parts must not fold (their base would prune the head); results withdraw with their visible calls",
  );
  const warn = result.result.warnings.find((w) => w.startsWith("Excluded"));
  assert.ok(warn, `expected an exclusion warning, got: ${JSON.stringify(result.result.warnings)}`);
  assert.match(warn!, /Excluded 1 protected message\(s\) m00003/);
  assert.match(warn!, /Their element's other 2 row\(s\)/, "names the sibling rows saved with the element");
  assert.match(warn!, /folds whole or not at all/);
  // The rendered view must actually keep the promise the receipt makes:
  // every row of the protected element is still visible.
  const view = prune(msgs, result.state).map((m) => m.id);
  for (const id of ["e", "e#p1", "e#p2"]) {
    assert.ok(view.includes(id), `protected element row ${id} must stay visible in the rendered view, got: ${view.join(",")}`);
  }
});

test("#8159-parity: a protected row with NO element-mates keeps the byte-identical advisory carve", () => {
  // The #3953 tail-brush shape (single-row protected messages): behavior and
  // warning must be exactly as before — no new sibling clause.
  const messages: CoreMessage[] = [];
  for (let i = 1; i <= 8; i++) messages.push(asst(`p${i}`, `b${i}`));
  const { core, state, messages: msgs } = setup(messages, []);
  const result = apply(core, state, msgs, ["m00007", "m00008"], "m00002", "m00008");
  assert.equal(result.result.blocksCreated, 1);
  const block = result.state.blocks.find((b) => b.active)!;
  assert.deepEqual(block.effectiveMessageIds, ["p2", "p3", "p4", "p5", "p6"]);
  const warn = result.result.warnings.find((w) => w.startsWith("Excluded"));
  assert.ok(warn);
  assert.match(warn!, /Excluded 2 protected message\(s\) m00007, m00008/);
  assert.doesNotMatch(warn!, /element's other/, "no sibling clause when the protected rows have no element-mates");
});

test("#8159: whole multi-part element folds when UNPROTECTED; an interior protected element truncates at its start", () => {
  // x-element (reasoning + 2 calls + 2 results) is entirely in range and NOT
  // protected → folds whole. q (single-row user message) is protected and
  // interior → the fold truncates before it (the #3953 rule, now cutting at
  // element starts).
  const messages = [
    user("u0"), // m00001
    reasoning("x"), // m00002
    toolCall("x#p1", "c1"), // m00003
    toolCall("x#p2", "c2"), // m00004
    toolResult("r1", "c1"), // m00005
    toolResult("r2", "c2"), // m00006
    user("q"), // m00007 — PROTECTED
    asst("q1"), // m00008
  ];
  const { core, state, messages: msgs } = setup(messages, ["m00007"]);
  const result = apply(core, state, msgs, ["m00007"], "m00002", "m00008");
  assert.equal(result.result.blocksCreated, 1);
  const block = result.state.blocks.find((b) => b.active)!;
  assert.deepEqual(
    block.effectiveMessageIds,
    ["x", "x#p1", "x#p2", "r1", "r2"],
    "the unprotected element folds whole (head, parts and results together)",
  );
  const warn = result.result.warnings.find((w) => w.startsWith("Excluded"));
  assert.ok(warn);
  assert.match(warn!, /Excluded 1 protected message\(s\) m00007/);
  assert.match(warn!, /truncated/i, "truncation still fires for an interior protected message");
  assert.doesNotMatch(warn!, /element's other/, "protected row has no element-mates — no sibling clause");
  const view = prune(msgs, result.state).map((m) => m.id);
  assert.ok(view.includes("q") && view.includes("q1"), "protected q and its reply stay visible");
});

test("#8159: a protected PART backs the #3953 truncation cut up to the element's head", () => {
  // e#p2 (a part) is protected and interior. The element's head + earlier
  // part sit BEFORE the first protected row — pre-#8159 the cut would leave
  // them on the fold side, re-covering the protected row's base. The cut now
  // lands at the element's start, so the whole element stays visible.
  const messages = [
    user("u0"), // m00001
    asst("a0"), // m00002
    asst("a2"), // m00003
    reasoning("e"), // m00004
    toolCall("e#p1", "c1"), // m00005
    toolCall("e#p2", "c2"), // m00006 — PROTECTED
    toolCall("e#p3", "c3"), // m00007
    toolResult("r1", "c1"), // m00008
    toolResult("r2", "c2"), // m00009
    toolResult("r3", "c3"), // m00010
    asst("a1"), // m00011
  ];
  const { core, state, messages: msgs } = setup(messages, ["m00006"]);
  const result = apply(core, state, msgs, ["m00006"], "m00002", "m00011");
  assert.equal(result.result.blocksCreated, 1);
  const block = result.state.blocks.find((b) => b.active)!;
  assert.deepEqual(
    block.effectiveMessageIds,
    ["a0", "a2"],
    "truncation backs up to the element head: everything from the head on (element + results + reply) stays visible",
  );
  const warn = result.result.warnings.find((w) => w.startsWith("Excluded"));
  assert.ok(warn);
  assert.match(warn!, /Excluded 1 protected message\(s\) m00006/);
  assert.match(warn!, /Their element's other 2 row\(s\)/, "head + earlier part are the saved sibling rows");
  assert.match(warn!, /truncated/i);
  const view = prune(msgs, result.state).map((m) => m.id);
  for (const id of ["e", "e#p1", "e#p2", "e#p3"]) {
    assert.ok(view.includes(id), `element row ${id} must stay visible, got: ${view.join(",")}`);
  }
});
