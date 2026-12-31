// Rule-based TIER protection in the plan (the #4348 "newest 3 compress" is only
// a small exhaust optimization — this is the load-bearing rule the user asked
// for): a fold that distills blocks produces a block one tier above the lowest
// tier it consumes, and may consume ONLY blocks of a strictly lower tier. So a
// fold producing tier T protects every existing block of tier >= T. This is the
// fix for "a later fold removes an earlier compression block".
//
//   t1 fold (raw only, produces tier 1)  → consumes NO existing block
//   t2 fold (distills tier-1, produces 2) → consumes tier-1, protects tier-2+
//   t3 fold (distills tier-2, produces 3) → consumes tier-1/2, protects tier-3
import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import {
  DefaultPlanStrategy,
  collectTierProtectedBlockMessageIds,
} from "../src/plan-strategy.js";
import type { CompressionBlock, CompressionState, CoreMessage } from "../src/types.js";

function textMsg(id: string, text: string, role: CoreMessage["role"] = "user"): CoreMessage {
  return { id, role, contentType: "text", text };
}

/** Hand-built block: tier + ref span + the raw message ids it backs. */
function block(
  blockId: string,
  tier: 1 | 2 | 3,
  directMessageIds: string[],
  startRef: string,
  endRef: string,
): CompressionBlock {
  return {
    blockId,
    runId: blockId,
    tier,
    summary: "x".repeat(40),
    directMessageIds,
    effectiveMessageIds: [...directMessageIds],
    directBlockIds: [],
    compressedTokens: 100,
    createdAt: 0,
    survivedCount: 0,
    generation: { kind: "single" },
    active: true,
    startRef,
    endRef,
  };
}

/** State with messageRefs.byRaw mapping raw ids → refs m00001.. plus blocks. */
function stateWith(messages: CoreMessage[], blocks: CompressionBlock[]): CompressionState {
  const state = createInitialState();
  // byRaw: raw id → ref. assignRefs needs a real message list; we only need the
  // map, so build it directly in the same mNNNNN shape the kernel uses.
  const byRaw: Record<string, string> = {};
  messages.forEach((m, i) => {
    byRaw[m.id] = "m" + String(i + 1).padStart(5, "0");
  });
  state.messageRefs = { byRaw, byRef: Object.fromEntries(Object.entries(byRaw).map(([k, v]) => [v, k])) };
  state.blocks = blocks;
  return state;
}

test("collectTierProtectedBlockMessageIds: a fold distilling tier-1 protects a co-spanned tier-2 block", () => {
  const messages = [
    textMsg("a1", "t1 block body"),
    textMsg("a2", "t1 block body"),
    textMsg("b1", "t2 block body"),
    textMsg("b2", "t2 block body"),
  ];
  const b1 = block("b1blk", 1, ["a1", "a2"], "m00001", "m00002"); // tier-1, refs 1-2
  const b2 = block("b2blk", 2, ["b1", "b2"], "m00003", "m00004"); // tier-2, refs 3-4
  const state = stateWith(messages, [b1, b2]);

  // One candidate spanning BOTH blocks (refs m00001..m00004). Lowest tier in
  // span = 1 → the fold produces tier 2 → it may consume tier-1 (b1blk) but
  // must protect tier-2 (b2blk).
  const candidates = [{ startRef: "m00001", endRef: "m00004" }];
  const protectedIds = collectTierProtectedBlockMessageIds(state, candidates);

  assert.deepEqual(
    [...protectedIds].sort(),
    ["b1", "b2"],
    "the tier-2 block's messages must be protected; the tier-1 block's are foldable",
  );
});

test("collectTierProtectedBlockMessageIds: a raw-only fold (no blocks in span) protects nothing", () => {
  const messages = [textMsg("r1", "raw"), textMsg("r2", "raw")];
  const state = stateWith(messages, []);
  const candidates = [{ startRef: "m00001", endRef: "m00002" }];
  assert.equal(collectTierProtectedBlockMessageIds(state, candidates).size, 0);
});

test("collectTierProtectedBlockMessageIds: a fold distilling tier-2 protects a co-spanned tier-3 block", () => {
  const messages = [
    textMsg("c1", "t2 body"),
    textMsg("c2", "t2 body"),
    textMsg("d1", "t3 body"),
    textMsg("d2", "t3 body"),
  ];
  const b2 = block("b2blk", 2, ["c1", "c2"], "m00001", "m00002");
  const b3 = block("b3blk", 3, ["d1", "d2"], "m00003", "m00004");
  const state = stateWith(messages, [b2, b3]);
  const candidates = [{ startRef: "m00001", endRef: "m00004" }];
  const protectedIds = collectTierProtectedBlockMessageIds(state, candidates);
  assert.deepEqual(
    [...protectedIds].sort(),
    ["d1", "d2"],
    "tier-3 block protected; tier-2 foldable (fold produces tier 3)",
  );
});

test("DefaultPlanStrategy.plan merges tier protection into protectedRefs (as mNNNNN refs)", () => {
  const messages = [
    textMsg("a1", "t1 body"),
    textMsg("b1", "t2 body"),
  ];
  const b1 = block("b1blk", 1, ["a1"], "m00001", "m00001");
  const b2 = block("b2blk", 2, ["b1"], "m00002", "m00002");
  const state = stateWith(messages, [b1, b2]);
  const config = defaultConfig();
  const plan = new DefaultPlanStrategy().plan({
    candidates: [{ startRef: "m00001", endRef: "m00002" }],
    candidateProtectedRefs: new Set(),
    messages,
    state,
    config,
  });
  // tier-2 block (b1 ref m00002) protected; tier-1 block (a1 ref m00001) foldable.
  assert.ok(plan.protectedRefs.has("m00002"), "tier-2 block ref must be in protectedRefs");
  assert.ok(!plan.protectedRefs.has("m00001"), "tier-1 block ref must NOT be protected");
});
