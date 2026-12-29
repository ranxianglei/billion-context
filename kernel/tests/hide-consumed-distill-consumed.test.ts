import { test } from "node:test";
import assert from "node:assert/strict";
import { hideConsumedCompressCalls } from "../src/hide-consumed.js";
import { createInitialState } from "../src/state.js";
import type { CompressionBlock, CompressionState, CoreMessage } from "../src/types.js";

// #8312 (refined): a tier-1 compress call whose block was CONSUMED by a higher
// tier (distilled into a parent block, i.e. the block id appears in some block's
// directBlockIds) is a redundant carrier — the summary now lives in the distill
// block and the distill call is the visible receipt. It must be REMOVED so the
// context does not pile up stale t1 summaries. A block that is merely
// presence-lost (inactive but NOT consumed) must stay visible — hiding its call
// is the #8319 one-way ratchet. This test pins both halves of that distinction.

function block(o: Partial<CompressionBlock>): CompressionBlock {
  return {
    blockId: "b0", runId: "r0", tier: 1, summary: "summary",
    directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
    createdAt: Date.now(), survivedCount: 0, generation: "young", active: true,
    ...o,
  };
}
function lineCall(callId: string, startRef: string, endRef: string, topic: string, summary: string): CoreMessage {
  return {
    id: `call-${callId}`, role: "assistant", contentType: "tool-call",
    toolName: "compress", toolCallId: callId,
    text: JSON.stringify({ content: `${startRef}–${endRef} ${topic}\n${summary}` }),
  };
}
function receipt(callId: string, detail: string): CoreMessage {
  return {
    id: `result-${callId}`, role: "tool", contentType: "tool-result",
    toolName: "compress", toolCallId: callId,
    text: `[Compressed ${detail}]`,
  };
}
function textMsg(id: string, content: string): CoreMessage {
  return { id, role: "user", contentType: "text", text: content };
}

test("t1 folds CONSUMED by a t2 distill are removed; the distill call stays (#8312)", () => {
  const state: CompressionState = createInitialState();
  state.blocks.push(
    // t1 blocks — consumed (active:false) by the t2 distill below
    block({ blockId: "b1", compressCallId: "callA", startRef: "m00001", endRef: "m00010", active: false }),
    block({ blockId: "b2", compressCallId: "callB", startRef: "m00011", endRef: "m00020", active: false }),
    // t2 distill block — consumes b1,b2; active
    block({ blockId: "b3", compressCallId: "callD", tier: 2, startRef: "m00001", endRef: "m00020", active: true, directBlockIds: ["b1", "b2"] }),
  );
  const msgs: CoreMessage[] = [
    textMsg("u1", "work"),
    lineCall("callA", "m00001", "m00010", "setup", "s".repeat(4000)),
    receipt("callA", "m00001–m00010 setup → 1 block(s), ~1000 tokens saved."),
    lineCall("callB", "m00011", "m00020", "second", "y".repeat(4000)),
    receipt("callB", "m00011–m00020 second → 1 block(s), ~1000 tokens saved."),
    lineCall("callD", "m00001", "m00020", "distill", "d".repeat(4000)),
    receipt("callD", "b1–b2 distill → 1 block(s), ~800 tokens saved."),
  ];
  const { messages, hidden } = hideConsumedCompressCalls(state, msgs);

  // Both t1 calls AND their receipts are removed (2 calls + 2 results = 4).
  assert.equal(hidden, 4, "both t1 carrier pairs are removed");
  assert.equal(messages.find((m) => m.toolCallId === "callA"), undefined, "t1 callA removed");
  assert.equal(messages.find((m) => m.toolCallId === "callB"), undefined, "t1 callB removed");
  // The t2 distill call + receipt stay visible as the current receipt.
  const callD = messages.find((m) => m.toolCallId === "callD");
  assert.ok(callD, "t2 distill call stays");
  assert.ok(!callD!.text!.includes("[stale compress"), "t2 distill call is intact, not stubbed");
  assert.ok(messages.find((m) => m.toolCallId === "callD" && m.contentType === "tool-result"), "t2 receipt stays");
  // The non-compress text message is untouched.
  assert.ok(messages.find((m) => m.id === "u1"), "unrelated text survives");
});

test("t1 fold presence-lost (NOT consumed) stays visible — #8319 ratchet guard (#8312)", () => {
  const state: CompressionState = createInitialState();
  state.blocks.push(
    // t1 block — inactive (presence-lost) but NOT in any directBlockIds → not consumed
    block({ blockId: "b1", compressCallId: "callA", startRef: "m00001", endRef: "m00010", active: false }),
  );
  const msgs: CoreMessage[] = [
    textMsg("u1", "work"),
    lineCall("callA", "m00001", "m00010", "setup", "s".repeat(4000)),
    receipt("callA", "m00001–m00010 setup → 1 block(s), ~1000 tokens saved."),
  ];
  const { messages, hidden } = hideConsumedCompressCalls(state, msgs);
  // Presence-lost (not consumed) → the carrier stays; hiding it is the #8319 ratchet.
  assert.equal(hidden, 0, "presence-lost carrier is NOT removed");
  assert.ok(messages.find((m) => m.toolCallId === "callA"), "presence-lost t1 call stays visible");
});

test("partial consumption: a call claiming a consumed AND a presence-lost block stays (#8312)", () => {
  const state: CompressionState = createInitialState();
  state.blocks.push(
    // One call claims b1 (consumed) and b2 (presence-lost). b1 ∈ b3.directBlockIds.
    block({ blockId: "b1", compressCallId: "callA", startRef: "m00001", endRef: "m00005", active: false }),
    block({ blockId: "b2", compressCallId: "callA", startRef: "m00006", endRef: "m00010", active: false }),
    block({ blockId: "b3", compressCallId: "callD", tier: 2, startRef: "m00001", endRef: "m00005", active: true, directBlockIds: ["b1"] }),
  );
  const msgs: CoreMessage[] = [
    textMsg("u1", "work"),
    lineCall("callA", "m00001", "m00010", "batch", "s".repeat(4000)),
    receipt("callA", "m00001–m00010 → 2 block(s)"),
  ];
  const { messages, hidden } = hideConsumedCompressCalls(state, msgs);
  // b2 is presence-lost (not consumed) → keep the call to protect #8319 for b2.
  assert.equal(hidden, 0, "mixed consumed+presence-lost call stays (protects the presence-lost block)");
  assert.ok(messages.find((m) => m.toolCallId === "callA"), "mixed call stays visible");
});