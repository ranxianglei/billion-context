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

// #10286 (the incident's exact shape): a t2 distillation's NEW block —
// created by the compress call currently folding, therefore OUTSIDE
// preFoldBlockIds — has all three presence signals structurally absent
// (its covered ids were retired by the earlier fold, its carrier acp_summary_b2
// has never been rendered, and no ledgerSeq stamp survives inside its ranges).
// On the proxy channel the compress exchange is ephemeral by design, so
// freshFold never fires and the pre-fix code deactivated the block at birth:
// the D op retired the old carrier while the new summary never reached the
// flow table. With preFoldBlockIds set, a block outside the set is exempt.
test("#10286: a fold's NEW block (outside preFoldBlockIds) survives with no presence signal and no compress call", () => {
  const state = createInitialState();
  state.blocks.push(
    // b1: the pre-existing t1 block the distillation consumes.
    makeBlock({ blockId: "b1", tier: 1, effectiveMessageIds: ["gone1", "gone2"] }),
    // b2: the distillation's output — direct ids empty (block-boundary fold),
    // effective ids inherited from b1 (all gone from the view), consumed b1.
    makeBlock({
      blockId: "b2",
      tier: 2,
      effectiveMessageIds: ["gone1", "gone2"],
      directBlockIds: ["b1"],
    }),
  );

  const result = syncBlocks([msg("q")], state, {
    preFoldBlockIds: new Set(["b1"]),
  });
  const byId = new Map(result.state.blocks.map((b) => [b.blockId, b]));
  assert.equal(
    byId.get("b2")!.active,
    true,
    "the new block's absence is structural (its carrier is THIS pass's product), not evidence it no longer exists",
  );
  assert.equal(byId.get("b1")!.active, false, "the consumed block is still retired");
  // The consumed branch retires without recording a stillPresent deactivation
  // — the exemption must not add b2 to the list either.
  assert.deepEqual(result.deactivated, [], "the new block is not recorded as deactivated");
});

// Control: a block INSIDE preFoldBlockIds (pre-existing, not created by the
// compress call currently folding) with no presence signal still deactivates —
// the truncation-fork protection is untouched by the exemption.
test("#10286 control: a pre-existing block inside preFoldBlockIds with no presence signal still deactivates", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", effectiveMessageIds: ["gone1", "gone2"] }),
  );

  const result = syncBlocks([msg("q")], state, {
    preFoldBlockIds: new Set(["b1"]),
  });
  assert.equal(result.state.blocks[0]!.active, false);
  assert.deepEqual(result.deactivated, ["b1"]);
});

// Control: a block whose covered ids ARE present in the view stays active
// through the same opts — the exemption only guards the stillPresent
// branch; the consumed/expanded/retired branches above it run before it and
// are untouched by it.
test("#10286 control: presence still wins — a new block whose covered messages are still in the view stays active", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b2", tier: 2, effectiveMessageIds: ["here1"] }),
  );

  const result = syncBlocks([msg("here1"), msg("q")], state, {
    preFoldBlockIds: new Set(["b1"]),
  });
  assert.equal(result.state.blocks[0]!.active, true);
  assert.deepEqual(result.deactivated, []);
});
