import { test } from "node:test";
import assert from "node:assert/strict";
import { syncBlocks } from "../src/sync.js";
import { createInitialState } from "../src/state.js";
import type { CompressionBlock, CoreMessage } from "../src/types.js";

function msg(id: string): CoreMessage {
  return { id, role: "user", contentType: "text", text: id };
}

// A model `compress` tool-call as it rides in the client's view during the
// turn(s) right after a fold (the host has not yet folded the exchange away).
function compressCall(id: string): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId: "call_83280126",
    text: '{"content":"m00001\\u2013m00014"}',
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

// The incident shape: a freshly-folded block whose folded messages are all
// gone from the view (host D-retired them) AND a compress exchange is still
// visible. The server strips that turn's carriers, so the block's three
// presence signals (covered id / carrier / seq interval) are all absent —
// pre-fix this deactivated the block (breaking decompress on a fold the user
// can still see); post-fix the fresh-fold exemption keeps it active.
test("fresh fold: covered gone + visible compress call ⇒ block stays active", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", effectiveMessageIds: ["gone1", "gone2"] }),
  );

  const result = syncBlocks([compressCall("cc"), msg("q")], state);
  assert.equal(
    result.state.blocks[0]!.active,
    true,
    "a visible compress exchange exempts the presence deactivation",
  );
  assert.deepEqual(result.deactivated, []);
});

// Control: the SAME covered-gone situation with NO visible compress exchange
// (a host TRUNCATION, not a fold) must still deactivate — otherwise truncated
// blocks would leak (truncation-fork.test.ts relies on this).
test("control: covered gone, no compress call ⇒ block deactivates", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", effectiveMessageIds: ["gone1", "gone2"] }),
  );

  const result = syncBlocks([msg("q")], state);
  assert.equal(result.state.blocks[0]!.active, false);
  assert.deepEqual(result.deactivated, ["b1"]);
});

// A non-compress tool-call is NOT a fold witness — covered-gone still
// deactivates.
test("control: a non-compress tool-call is not a fresh-fold witness", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", effectiveMessageIds: ["gone1", "gone2"] }),
  );
  const bashCall = {
    id: "cc",
    role: "assistant",
    contentType: "tool-call",
    toolName: "bash",
    toolCallId: "call_1",
    text: "ls",
  } as unknown as CoreMessage;

  const result = syncBlocks([bashCall, msg("q")], state);
  assert.equal(result.state.blocks[0]!.active, false);
  assert.deepEqual(result.deactivated, ["b1"]);
});
