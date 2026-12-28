import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import type { CoreMessage } from "../src/types.js";

// #9176: the reasoning-blank node (blankCompressReasoning) — the kernel-side
// replacement for the host's #651 reasoning-drop. Blank (text -> "") rather than
// delete, so the wire keeps a near-empty reasoning block instead of removing it.
const R = (text: string, id = "r"): CoreMessage => ({ id, role: "assistant", contentType: "reasoning", text });
const CALL = (toolName = "compress", toolCallId = "t1"): CoreMessage => ({ id: "c", role: "assistant", contentType: "tool-call", toolName, toolCallId, text: "{}" });
const RESULT = (toolCallId = "t1"): CoreMessage => ({ id: "res", role: "user", contentType: "tool-result", toolName: "compress", toolCallId, text: "ok" });
const USER = (text = "hi"): CoreMessage => ({ id: "u", role: "user", contentType: "text", text });
const TEXT = (text = "hm"): CoreMessage => ({ id: "txt", role: "assistant", contentType: "text", text });

function run(messages: CoreMessage[], reasoningBlank?: { enabled?: boolean; threshold?: number; tail?: boolean }): CoreMessage[] {
  const core = createCore();
  const result = core.processTurn({
    messages,
    state: createInitialState(),
    config: { ...defaultConfig(100000), reasoningBlank },
    tokenCount: 100,
    renderTags: "none",
  });
  return result.messages;
}

const reasoningText = (messages: CoreMessage[], id: string): string =>
  messages.find((m) => m.id === id)?.text ?? "<missing>";

test("closed compress round: oversized reasoning is blanked (text -> empty)", () => {
  const out = run([R("x".repeat(3000)), CALL(), RESULT(), USER("next")], { enabled: true, threshold: 2048 });
  assert.equal(reasoningText(out, "r"), "", "reasoning before a closed compress round is blanked");
  assert.ok(out.some((m) => m.contentType === "tool-call" && m.toolName === "compress"), "the compress call itself survives");
});

test("node is inert when reasoningBlank is absent (no behavior change)", () => {
  const out = run([R("x".repeat(3000)), CALL(), RESULT(), USER("next")], undefined);
  assert.equal(reasoningText(out, "r"), "x".repeat(3000), "reasoning untouched when the node is disabled");
});

test("in-flight round (result is the last message): never touched", () => {
  const out = run([USER("q"), R("x".repeat(3000)), CALL(), RESULT()], { enabled: true, threshold: 2048 });
  assert.equal(reasoningText(out, "r"), "x".repeat(3000), "in-flight reasoning is preserved");
});

test("result pending (call without any result): never touched", () => {
  const out = run([R("x".repeat(3000)), CALL(), TEXT("next round already started")], { enabled: true, threshold: 2048 });
  assert.equal(reasoningText(out, "r"), "x".repeat(3000));
});

test("exactly-threshold reasoning is kept (strictly-greater gate)", () => {
  const out = run([R("x".repeat(2048)), CALL(), RESULT(), USER("next")], { enabled: true, threshold: 2048 });
  assert.equal(reasoningText(out, "r"), "x".repeat(2048), "exactly-threshold is NOT blanked (> gate)");
});

test("one-over threshold is blanked", () => {
  const out = run([R("x".repeat(2049)), CALL(), RESULT(), USER("next")], { enabled: true, threshold: 2048 });
  assert.equal(reasoningText(out, "r"), "", "one over threshold is blanked");
});

test("only compress calls select the blank — other tool calls keep their reasoning", () => {
  const out = run([R("x".repeat(3000)), CALL("bash", "t2"), RESULT("t2"), USER("next")], { enabled: true, threshold: 2048 });
  assert.equal(reasoningText(out, "r"), "x".repeat(3000), "a non-compress tool call does not trigger blanking");
});

test("tail scope (#7144): a closed non-compress round IS blanked when tail=true", () => {
  const out = run([R("x".repeat(3000)), CALL("bash", "t2"), RESULT("t2"), USER("next")], { enabled: true, threshold: 2048, tail: true });
  assert.equal(reasoningText(out, "r"), "", "tail scope blanks any closed round, not just compress");
});

test("tail scope off: a closed non-compress round is NOT blanked", () => {
  const out = run([R("x".repeat(3000)), CALL("bash", "t2"), RESULT("t2"), USER("next")], { enabled: true, threshold: 2048, tail: false });
  assert.equal(reasoningText(out, "r"), "x".repeat(3000), "without tail scope, non-compress rounds are kept");
});
