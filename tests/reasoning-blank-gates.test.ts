import { test } from "node:test";
import assert from "node:assert/strict";
import { computeReasoningBlankConfig } from "../src/server.ts";
import type { BiliMessage } from "acp-kernel/wire";

// #9176: the host-side GATE for the kernel reasoning-blank node. The kernel
// CoreMessage carries no rawAnthropicBlock, so strict-echo / signed-thinking /
// kill-switch are decided here and passed down as Config.reasoningBlank.
const R = (text: string, id = "r"): BiliMessage => ({ id, role: "assistant", contentType: "reasoning", text });

test("normal: gate enabled with the resolved defaults", () => {
  const cfg = computeReasoningBlankConfig([R("x".repeat(3000))], undefined, false);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.threshold, 2048);
  assert.equal(cfg.tail, false);
});

test("strict-echo upstream: gate disabled (#684)", () => {
  const cfg = computeReasoningBlankConfig([R("x".repeat(3000))], undefined, true);
  assert.equal(cfg.enabled, false, "strict-echo must round-trip reasoning, gate off");
});

test("signed thinking block: gate disabled (#1658)", () => {
  const signed: BiliMessage = { ...R("x".repeat(3000)), thinkingSignature: "sig" };
  const cfg = computeReasoningBlankConfig([signed], undefined, false);
  assert.equal(cfg.enabled, false, "signed thinking must round-trip with its tool sibling, gate off");
});

test("redacted_thinking sidecar: gate disabled", () => {
  // A redacted_thinking block is a non-reasoning content block carrying the
  // sidecar verbatim — hasSignedThinkingBlock catches it via rawAnthropicBlock
  // (the reasoning-contentType branch only inspects thinkingSignature).
  const redacted: BiliMessage = { id: "rb", role: "assistant", contentType: "text", text: "", rawAnthropicBlock: { type: "redacted_thinking" } };
  const cfg = computeReasoningBlankConfig([redacted], undefined, false);
  assert.equal(cfg.enabled, false);
});

test("kill-switch drop:false: gate disabled", () => {
  const cfg = computeReasoningBlankConfig([R("x".repeat(3000))], { drop: false }, false);
  assert.equal(cfg.enabled, false, "drop:false kill-switch disables blanking");
});

test("custom threshold/tail pass through", () => {
  const cfg = computeReasoningBlankConfig([R("x".repeat(100))], { threshold: 500, tail: true }, false);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.threshold, 500);
  assert.equal(cfg.tail, true);
});
