import { test } from "node:test";
import assert from "node:assert/strict";
import { syncBlocks } from "../src/sync.js";
import { createInitialState } from "../src/state.js";
import type { CompressionBlock, CoreMessage } from "../src/types.js";

function msg(id: string): CoreMessage {
  return { id, role: "user", contentType: "text", text: id };
}

// The compress tool-call that produced the fold. Its toolCallId is what the
// block records as `compressCallId`, and what the receipt echoes back.
const COMPRESS_CALL_ID = "call_83190001";

// A compress tool-RESULT (receipt) as it rides in the client's view. The
// incident shape: the host's incremental resend TRIMMED the paired compress
// tool-call but LEFT this receipt behind — an orphaned receipt.
function compressReceipt(id: string, toolCallId: string): CoreMessage {
  return {
    id,
    role: "tool",
    contentType: "tool-result",
    toolCallId,
    text: "[Compressed m00001–m00014 → 1 block(s), ~1200 tokens saved]",
  } as unknown as CoreMessage;
}

function makeBlock(
  overrides: Partial<CompressionBlock> & { blockId: string },
): CompressionBlock {
  return {
    runId: "r1",
    tier: 1,
    summary: "s",
    directMessageIds: [],
    effectiveMessageIds: [],
    directBlockIds: [],
    createdAt: 0,
    survivedCount: 0,
    generation: "young",
    active: true,
    ...overrides,
  };
}

// The #8319 incident shape: a folded block whose folded messages are all gone
// from the view, AND the compress tool-call was trimmed away by the host's
// incremental resend — but its receipt (tool-result) is still present. The
// receipt is the fold's summary carrier, so the fold is still live. Pre-fix
// the kernel saw no compress call and deactivated the block, stranding the
// summary in an inactive block that decompress refuses ("compressed, then
// gone"). Post-fix the orphaned receipt keeps the block active.
test("#8319: covered gone + trimmed compress call + orphaned receipt ⇒ block stays active", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({
      blockId: "b1",
      effectiveMessageIds: ["gone1", "gone2"],
      compressCallId: COMPRESS_CALL_ID,
    }),
  );

  const result = syncBlocks(
    [compressReceipt("receipt1", COMPRESS_CALL_ID), msg("q")],
    state,
  );
  assert.equal(
    result.state.blocks[0]!.active,
    true,
    "an orphaned compress receipt keeps the fold active",
  );
  assert.deepEqual(result.deactivated, []);
});

// Control: the SAME covered-gone situation with NO compress exchange at all
// (a host TRUNCATION removes the receipt together with the call) must still
// deactivate — otherwise truncated blocks would leak.
test("#8319 control: covered gone, no compress call, no receipt ⇒ block deactivates", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({
      blockId: "b1",
      effectiveMessageIds: ["gone1", "gone2"],
      compressCallId: COMPRESS_CALL_ID,
    }),
  );

  const result = syncBlocks([msg("q")], state);
  assert.equal(result.state.blocks[0]!.active, false);
  assert.deepEqual(result.deactivated, ["b1"]);
});

// Control: a receipt whose toolCallId does NOT match the block's compressCallId
// is not this fold's carrier — it must not keep the block active.
test("#8319 control: a mismatched receipt is not this fold's carrier ⇒ block deactivates", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({
      blockId: "b1",
      effectiveMessageIds: ["gone1", "gone2"],
      compressCallId: COMPRESS_CALL_ID,
    }),
  );

  const result = syncBlocks(
    [compressReceipt("receipt1", "call_some_other_tool"), msg("q")],
    state,
  );
  assert.equal(result.state.blocks[0]!.active, false);
  assert.deepEqual(result.deactivated, ["b1"]);
});

// Control: a block WITHOUT a compressCallId (the applyCompression path) is not
// touched by this clause — an unrelated receipt must not keep it active.
test("#8319 control: block without compressCallId is unaffected by a receipt ⇒ deactivates", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({
      blockId: "b1",
      effectiveMessageIds: ["gone1", "gone2"],
      // no compressCallId — applyCompression path
    }),
  );

  const result = syncBlocks(
    [compressReceipt("receipt1", COMPRESS_CALL_ID), msg("q")],
    state,
  );
  assert.equal(result.state.blocks[0]!.active, false);
  assert.deepEqual(result.deactivated, ["b1"]);
});