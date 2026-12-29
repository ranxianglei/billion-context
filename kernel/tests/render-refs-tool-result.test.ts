import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { renderVisibleRefs } from "../src/render-refs.js";
import { defaultConfig } from "../src/config.js";
import type { CompressionState, CoreMessage } from "../src/types.js";

function toolCall(id: string, callId: string, args: string): CoreMessage {
  return { id, role: "assistant", contentType: "tool-call", toolName: "shell", toolCallId: callId, text: args };
}
function toolResult(id: string, callId: string, out: string): CoreMessage {
  return { id, role: "tool", contentType: "tool-result", toolCallId: callId, toolName: "shell", text: out };
}

const MESSAGES: CoreMessage[] = [
  { id: "u1", role: "user", contentType: "text", text: "run the probe" },
  toolCall("c1", "call_1", '{"command":"probe M512"}'),
  toolResult("r1", "call_1", "M512 OK"),
  { id: "a1", role: "assistant", contentType: "text", text: "512 is fine." },
];

function stateWithRefs(messages: CoreMessage[]): CompressionState {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  return state;
}

const TAG_OPEN = "<acp";

test("text-plus-tool-result tags text and tool-result, leaves tool-call pristine", () => {
  const state = stateWithRefs(MESSAGES);
  const rendered = renderVisibleRefs(MESSAGES, state, (t) => Math.ceil(t.length / 4), "text-plus-tool-result");
  const [u1, c1, r1, a1] = rendered;
  assert.ok(u1!.text!.startsWith(TAG_OPEN), "user text tagged");
  assert.equal(c1!.text, '{"command":"probe M512"}', "tool-call args must stay pristine");
  assert.ok(r1!.text!.startsWith(TAG_OPEN), "tool-result tagged");
  assert.ok(r1!.text!.includes(">m00003</acp>\nM512 OK"), "tool-result tag carries its ref and keeps content after");
  assert.ok(a1!.text!.startsWith(TAG_OPEN), "assistant text tagged");
});

test("text-only is unchanged: tool-result stays pristine (regression guard)", () => {
  const state = stateWithRefs(MESSAGES);
  const rendered = renderVisibleRefs(MESSAGES, state, (t) => Math.ceil(t.length / 4), "text-only");
  const [, c1, r1] = rendered;
  assert.equal(c1!.text, '{"command":"probe M512"}');
  assert.equal(r1!.text, "M512 OK", "text-only must not tag tool results");
});

test("all is unchanged: every message tagged", () => {
  const state = stateWithRefs(MESSAGES);
  const rendered = renderVisibleRefs(MESSAGES, state, (t) => Math.ceil(t.length / 4), "all");
  for (const m of rendered) assert.ok(m.text!.startsWith(TAG_OPEN), `${m.id} tagged`);
});

test("none is unchanged: nothing tagged", () => {
  const state = stateWithRefs(MESSAGES);
  const rendered = renderVisibleRefs(MESSAGES, state, (t) => Math.ceil(t.length / 4), "none");
  for (const m of rendered) assert.ok(!m.text!.includes(TAG_OPEN), `${m.id} untagged`);
});

test("text-plus-tool-result is idempotent (no double tags on re-render)", () => {
  const state = stateWithRefs(MESSAGES);
  const once = renderVisibleRefs(MESSAGES, state, (t) => Math.ceil(t.length / 4), "text-plus-tool-result");
  const twice = renderVisibleRefs(once, state, (t) => Math.ceil(t.length / 4), "text-plus-tool-result");
  const expectTags: Record<string, number> = { u1: 1, c1: 0, r1: 1, a1: 1 };
  for (const m of twice) {
    const count = m.text!.split(TAG_OPEN).length - 1;
    assert.equal(count, expectTags[m.id!], `${m.id} has ${expectTags[m.id!]} tag(s)`);
  }
  for (let i = 0; i < twice.length; i++) {
    assert.equal(twice[i]!.text, once[i]!.text, `${MESSAGES[i]!.id} byte-stable across re-render`);
  }
});

test("empty tool-result still gets a bare tag (ref stays addressable in the view)", () => {
  const messages: CoreMessage[] = [toolResult("r0", "call_x", "")];
  const state = stateWithRefs(messages);
  const rendered = renderVisibleRefs(messages, state, (t) => Math.ceil(t.length / 4), "text-plus-tool-result");
  assert.ok(rendered[0]!.text!.startsWith(TAG_OPEN));
  assert.ok(rendered[0]!.text!.endsWith("</acp>\n") || rendered[0]!.text!.trimEnd().endsWith("</acp>"));
});

test("processTurn renderTags=text-plus-tool-result tags tool results end-to-end", () => {
  const core = createCore();
  const state = createInitialState();
  const config = defaultConfig(100000);
  const turn = core.processTurn({
    messages: MESSAGES,
    state,
    config,
    tokenCount: 100,
    renderTags: "text-plus-tool-result",
  });
  const byId = new Map(turn.messages.map((m) => [m.id, m]));
  assert.ok(byId.get("r1")!.text!.startsWith(TAG_OPEN), "tool result tagged through the full pipeline");
  assert.equal(byId.get("c1")!.text, '{"command":"probe M512"}', "tool-call args pristine through the full pipeline");
});
