// #8834: a long single turn (many tool calls) must not fold away the user
// request that defines it. Rule 3 pinned only the newest user message, so
// an unclassified host injection spliced into the user channel after the
// real request stole the anchor role; once the turn outgrew the
// preserveRecentMessages window the nudge offered a range starting AT the
// request and the model answered an older question from the summary.
// Fix: the active turn's anchor joins the soft-protected zone; a previous turn unpins when a new turn
// starts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { defaultConfig } from "../src/config.js";
import { activeTurnAnchorId } from "../src/protected.js";
import { buildCompressibleRanges, computeProtectedRefs } from "../src/recommend.js";
import type { CoreMessage } from "../src/types.js";

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
  contentType: CoreMessage["contentType"] = "text",
): CoreMessage {
  return { id, role, contentType, text };
}

function toolPair(n: number): CoreMessage[] {
  return [
    { id: `call${n}`, role: "assistant", contentType: "tool-call", toolName: "read", toolCallId: `tc${n}`, text: `{"path":"f${n}"}` },
    { id: `res${n}`, role: "tool", contentType: "tool-result", toolName: "read", toolCallId: `tc${n}`, text: `file body ${n} `.repeat(60) },
  ];
}

function setup(messages: CoreMessage[]) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  return state;
}

// The #8834 shape: old turn, current request, an unclassified user-channel
// injection after it, then a long run of tool calls in the same turn.
function incidentMessages(): CoreMessage[] {
  const messages: CoreMessage[] = [
    msg("old-q", "older question ".repeat(40)),
    msg("old-a", "older answer ".repeat(40), "assistant"),
    msg("request", "current live request: implement the migration"),
    msg("injection", "progress reminder: keep going, step budget nominal"),
  ];
  for (let i = 1; i <= 12; i++) messages.push(...toolPair(i));
  return messages;
}

test("activeTurnAnchorId returns the request that started the active turn", () => {
  const messages = incidentMessages();
  assert.equal(activeTurnAnchorId(messages, new Set(), {}), "request");
});

test("Rule 3 protects the active request even when an injection follows it (#8834)", () => {
  const messages = incidentMessages();
  const state = setup(messages);
  const cfg = defaultConfig(200000, { preserveRecentMessages: 3, preserveRecentTokens: 0 });
  const protectedRefs = computeProtectedRefs(messages, state, cfg);
  const refOf = (id: string) => state.messageRefs.byRaw[id]!;
  assert.ok(protectedRefs.has(refOf("request")), "active request stays protected past the recent window");
  assert.ok(!protectedRefs.has(refOf("old-q")), "previous turn's request is foldable again");
});

test("no recommended range starts at or spans the active request (#8834)", () => {
  const messages = incidentMessages();
  const state = setup(messages);
  const cfg = defaultConfig(200000, { preserveRecentMessages: 3, preserveRecentTokens: 0 });
  const protectedRefs = computeProtectedRefs(messages, state, cfg);
  const { compressible } = buildCompressibleRanges(messages, state, cfg, protectedRefs);
  const requestRef = state.messageRefs.byRaw["request"]!;
  for (const range of compressible) {
    const start = Number(range.startRef.slice(1));
    const end = Number(range.endRef.slice(1));
    const at = Number(requestRef.slice(1));
    assert.ok(at < start || at > end, `range ${range.startRef}..${range.endRef} must not cover ${requestRef}`);
  }
});

test("applying a range over the active request never folds it (#8834)", () => {
  const messages = incidentMessages();
  const state = setup(messages);
  const cfg = defaultConfig(200000, { preserveRecentMessages: 3, preserveRecentTokens: 0 });
  const core = createCore();
  const requestRef = state.messageRefs.byRaw["request"]!;
  const lastRef = state.messageRefs.byRaw["res12"]!;
  const result = core.applyCompression({
    ranges: [{ startRef: requestRef, endRef: lastRef, summary: "A long enough summary body to satisfy the minimum summary length gate of fifty characters." }],
    messages,
    state,
    config: cfg,
  });
  for (const block of result.state.blocks.filter((b) => b.active)) {
    assert.ok(!block.effectiveMessageIds.includes("request"), "active request never folds");
  }
});

test("preserveRecentMessages = 0 still opts out fully", () => {
  const messages = incidentMessages();
  const state = setup(messages);
  const cfg = defaultConfig(200000, { preserveRecentMessages: 0, preserveRecentTokens: 0 });
  const protectedRefs = computeProtectedRefs(messages, state, cfg);
  assert.ok(!protectedRefs.has(state.messageRefs.byRaw["request"]!));
});
