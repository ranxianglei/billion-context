import { test } from "node:test";
import assert from "node:assert/strict";
import { hideConsumedCompressCalls } from "../src/hide-consumed.js";
import { coreToGoogle } from "../src/wire/google.js";
import { createInitialState } from "../src/state.js";
import type {
  CompressionBlock,
  CompressionState,
  CoreMessage,
} from "../src/types.js";

// #8122: hiding a signed compress call can orphan the turn's thought signature
// when an unsigned parallel sibling survives. Gemini verifies the signature on
// the FIRST functionCall part of a model turn, so the hide pass must keep the
// signature anchor visible. These tests pin that contract through the REAL
// hiding stage (hideConsumedCompressCalls) and the REAL Google reconstruction
// stage (coreToGoogle).

type SigMessage = CoreMessage & { googleThoughtSignature?: string };

function block(overrides: Partial<CompressionBlock>): CompressionBlock {
  return {
    blockId: "b0",
    runId: "r0",
    tier: 1,
    summary: "summary",
    directMessageIds: [],
    effectiveMessageIds: [],
    directBlockIds: [],
    createdAt: 1000,
    survivedCount: 0,
    generation: "young",
    active: true,
    ...overrides,
  };
}

// An INACTIVE compress block makes the compress call eligible for hiding.
function inactiveCompressState(compressCallId: string): CompressionState {
  return {
    ...createInitialState(),
    blocks: [
      block({
        blockId: "b1",
        compressCallId,
        active: false,
        startRef: "m1",
        endRef: "m2",
      }),
    ],
  };
}

function compressCall(
  toolCallId: string,
  signature?: string,
): SigMessage {
  const msg: SigMessage = {
    id: `mc-${toolCallId}`,
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId,
    text: JSON.stringify({
      content: [{ startId: "m1", endId: "m2", summary: "s" }],
    }),
  };
  if (signature !== undefined) msg.googleThoughtSignature = signature;
  return msg;
}

function workCall(toolCallId: string, toolName = "codemode"): SigMessage {
  return {
    id: `mc-${toolCallId}`,
    role: "assistant",
    contentType: "tool-call",
    toolName,
    toolCallId,
    text: JSON.stringify({ cmd: "ls" }),
  };
}

function compressResult(toolCallId: string): SigMessage {
  return {
    id: `mr-${toolCallId}`,
    role: "tool",
    contentType: "tool-result",
    toolName: "compress",
    toolCallId,
    text: "[Compressed m1-m2 -> 1 block(s)]",
  };
}

function workResult(toolCallId: string, toolName = "codemode"): SigMessage {
  return {
    id: `mr-${toolCallId}`,
    role: "tool",
    contentType: "tool-result",
    toolName,
    toolCallId,
    text: "ok",
  };
}

// The first functionCall part of the model turn, as reconstructed for Google.
function firstModelFunctionCall(
  messages: SigMessage[],
): { name?: string; thoughtSignature?: string } | undefined {
  const contents = coreToGoogle(messages);
  const modelContent = contents.find((c) => c.role === "model");
  const part = modelContent?.parts.find(
    (p) => (p as { functionCall?: unknown }).functionCall,
  ) as
    | { functionCall?: { name?: string }; thoughtSignature?: string }
    | undefined;
  return part
    ? {
        name: part.functionCall?.name,
        thoughtSignature: part.thoughtSignature,
      }
    : undefined;
}

test("signed compress + unsigned sibling: the signature anchor stays visible and replays on its original part", () => {
  const state = inactiveCompressState("compress-call");
  const messages: SigMessage[] = [
    compressCall("compress-call", "SIG_REAL"),
    workCall("codemode-call"),
    compressResult("compress-call"),
    workResult("codemode-call"),
  ];

  const { messages: out, hidden } = hideConsumedCompressCalls(
    state,
    messages,
  );

  // The signed compress call is kept (not hidden) so the signature survives.
  assert.equal(hidden, 0);
  const ids = out.map((m) => m.id);
  assert.ok(ids.includes("mc-compress-call"), "signed compress call kept");
  assert.ok(ids.includes("mr-compress-call"), "compress result kept (pair intact)");
  assert.ok(ids.includes("mc-codemode-call"), "unsigned sibling kept");
  assert.ok(ids.includes("mr-codemode-call"), "sibling result kept");

  // The FIRST model functionCall is the signed compress call and carries the
  // original signature — the surviving group no longer starts unsigned.
  const first = firstModelFunctionCall(out);
  assert.equal(first?.name, "compress");
  assert.equal(first?.thoughtSignature, "SIG_REAL");
});

test("standalone signed compress (no sibling) is RETAINED as the summary carrier (#8312)", () => {
  const state = inactiveCompressState("compress-call");
  const messages: SigMessage[] = [
    compressCall("compress-call", "SIG_REAL"),
    compressResult("compress-call"),
  ];

  const { messages: out, hidden } = hideConsumedCompressCalls(
    state,
    messages,
  );

  // #8312: the block is presence-lost (inactive), not an orphan — the call is
  // its summary carrier, so it stays. (The #8122 signature-anchor concern is
  // moot here: nothing is hidden, so no signature can be orphaned.)
  assert.equal(hidden, 0, "inactive block's call is its carrier — not hidden");
  assert.equal(out.length, 2);
  const ids = out.map((m) => m.id);
  assert.ok(ids.includes("mc-compress-call"), "signed compress call kept");
  assert.ok(ids.includes("mr-compress-call"), "compress result kept");
});

test("unsigned compress + unsigned sibling: the compress pair is RETAINED as the summary carrier (#8312)", () => {
  const state = inactiveCompressState("compress-call");
  const messages: SigMessage[] = [
    compressCall("compress-call"), // no signature
    workCall("codemode-call"),
    compressResult("compress-call"),
    workResult("codemode-call"),
  ];

  const { messages: out, hidden } = hideConsumedCompressCalls(
    state,
    messages,
  );

  // #8312: no signature to orphan AND the block is presence-lost (not an
  // orphan) — the compress call is its summary carrier, so the pair stays.
  assert.equal(hidden, 0, "inactive block's call is its carrier — not hidden");
  const ids = out.map((m) => m.id);
  assert.ok(ids.includes("mc-compress-call"), "unsigned compress call kept");
  assert.ok(ids.includes("mr-compress-call"), "compress result kept");
  assert.ok(ids.includes("mc-codemode-call"), "sibling kept");
  assert.ok(ids.includes("mr-codemode-call"), "sibling result kept");
});

test("a signed compress call that is NOT the group front is RETAINED as the summary carrier (#8312)", () => {
  // The real Gemini wire signs only the FIRST functionCall part, so a signed
  // call deeper in the group cannot arise from it. Under #8122 the guard kept
  // only the front signed call and hid a deeper one; under #8312 the block is
  // presence-lost (inactive), so the call is its summary carrier and is
  // RETAINED regardless of group position — the signature-anchor guard only
  // still matters for ORPHAN calls (no block), which continue to be hidden.
  const state = inactiveCompressState("compress-call");
  const messages: SigMessage[] = [
    workCall("codemode-call", "codemode"),
    compressCall("compress-call", "SIG_REAL"),
    workResult("codemode-call"),
    compressResult("compress-call"),
  ];

  const { messages: out, hidden } = hideConsumedCompressCalls(
    state,
    messages,
  );

  assert.equal(hidden, 0, "inactive block's call is its carrier — not hidden");
  const ids = out.map((m) => m.id);
  assert.ok(ids.includes("mc-compress-call"), "non-anchor compress call kept");
  assert.ok(ids.includes("mr-compress-call"), "compress result kept");
});
