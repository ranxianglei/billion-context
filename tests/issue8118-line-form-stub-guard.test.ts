// #8118 cross-check: the kernel's line-form carrier retirement stubs aged
// compress-call args to a 200-char prefix + a real block-id pointer. That
// stub is a NEW kind of visible display stub, so the host's #2749
// stub-resubmission guard MUST harvest it (otherwise a model could copy the
// line-form stub and re-fold the range under a truncated record — the exact
// #2749 data-loss bug). These tests pin that the line-form stub sits in the
// #2749 structural band (199/200 chars ending in U+2026) and is harvested +
// rejected on re-submission, exactly like the JSON-array stub.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CompressionBlock, CompressionState, CoreMessage } from "acp-kernel";
import { createInitialState } from "acp-kernel";
import { findVisibleStubResubmissions, visibleSummaryStubs, type RewriteCtx } from "../src/stream.ts";
import { parseCompressInput } from "../src/compress-tool.ts";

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
    compressedTokens: 0,
    ...overrides,
  };
}

const LONG = "x".repeat(5000);

function lineCall(
  toolCallId: string,
  startRef: string,
  endRef: string,
  topic: string,
  summary: string,
  id: string,
): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId,
    text: JSON.stringify({ content: `${startRef}\u2013${endRef} ${topic}\n${summary}` }),
  };
}

// Four line-form calls; call1 is the only aged one (newest 3 = call2..call4).
// Blocks carry the NORMALIZED refs the kernel records for a line-form fold.
function stateAndMessages(): { state: CompressionState; messages: CoreMessage[] } {
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      block({ blockId: "b1", compressCallId: "call1", startRef: "m00001", endRef: "m00002", summary: LONG }),
      block({ blockId: "b2", compressCallId: "call2", startRef: "m00003", endRef: "m00004", summary: LONG }),
      block({ blockId: "b3", compressCallId: "call3", startRef: "m00005", endRef: "m00006", summary: LONG }),
      block({ blockId: "b4", compressCallId: "call4", startRef: "m00007", endRef: "m00008", summary: LONG }),
    ],
  };
  const messages: CoreMessage[] = [
    lineCall("call1", "m1", "m2", "T1", LONG, "mc1"),
    lineCall("call2", "m3", "m4", "T2", LONG, "mc2"),
    lineCall("call3", "m5", "m6", "T3", LONG, "mc3"),
    lineCall("call4", "m7", "m8", "T4", LONG, "mc4"),
  ];
  return { state, messages };
}

test("#8118 the line-form stub is harvested by the #2749 guard (structural band)", () => {
  const { state, messages } = stateAndMessages();
  const stubs = visibleSummaryStubs(messages, state);
  assert.ok(stubs.size > 0, "at least one line-form stub harvested");
  for (const s of stubs) {
    assert.ok(s.length === 199 || s.length === 200, `stub length ${s.length}`);
    assert.ok(s.endsWith("\u2026"), "stub ends in U+2026");
  }
  // The harvested stub for call1's range names the real block b1.
  const withPointer = [...stubs].find((s) => s.includes("full summary in block b1"));
  assert.ok(withPointer, `a harvested stub names block b1: ${[...stubs].join(" | ")}`);
});

test("#8118 re-submitting a line-form stub is rejected by the #2749 guard", () => {
  const { state, messages } = stateAndMessages();
  const stubs = visibleSummaryStubs(messages, state);
  const stub = [...stubs].find((s) => s.includes("full summary in block b1"))!;
  assert.ok(stub, "a line-form stub with the b1 pointer is visible");
  const ctx = {
    messages,
    compressMessages: messages,
    session: { state },
  } as unknown as RewriteCtx;
  // The model copies the visible stub verbatim and re-folds a range under it.
  const hits = findVisibleStubResubmissions(
    ctx,
    parseCompressInput({ content: [{ startId: "m00003", endId: "m00005", summary: stub }] }).ranges,
  );
  assert.deepEqual(hits, [{ startRef: "m00003", endRef: "m00005" }], "line-form stub re-submission flagged");
  // A fresh, complete summary is not flagged.
  const clean = findVisibleStubResubmissions(
    ctx,
    parseCompressInput({ content: [{ startId: "m00003", endId: "m00005", summary: "a completely fresh summary" }] }).ranges,
  );
  assert.equal(clean.length, 0, "fresh summary passes");
});
