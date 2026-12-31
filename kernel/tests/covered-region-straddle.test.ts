import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCompressibleRanges,
  mergeRangesToThreshold,
} from "../src/recommend.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import type { Config, CoreMessage, CompressionBlock } from "../src/types.js";

// #9753: a message folded into an ACTIVE block leaves the visible array (its
// ref stays assigned) — a ref-map hole with NO array-index gap, structurally
// identical to a client-dropped dead ref (#3192). Array-adjacency segmentation
// must NOT bridge it into a span straddling the covered block (the "t1 eats
// t1" straddle: a message-range fold would then absorb the nested block at
// outputTier 1). buildCompressibleRanges treats a covered region exactly like a
// dead ref: split into adjacent live sub-spans, and mergeRangesToThreshold must
// not bridge them back across the hole.

function config(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
    nudge: {
      maxContextLimitPct: 0.55,
      minContextLimitPct: 0.45,
      frequency: 5,
      iterationThreshold: 15,
      force: "soft",
      growthRatio: 0.05,
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
    ...overrides,
  };
}

function msg(id: string, text: string): CoreMessage {
  return { id, role: "assistant", contentType: "text", text };
}

/** Mint refs m00001.. over the FULL id list, then hand back the state plus the
 *  source messages so a test can drop entries from the visible view. */
function setup(ids: string[]): { messages: CoreMessage[]; state: ReturnType<typeof createInitialState> } {
  const messages = ids.map((id) => msg(id, "x".repeat(2000)));
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  return { messages, state };
}

function coveredBlock(effectiveMessageIds: string[], active = true): CompressionBlock {
  return {
    blockId: "b1",
    runId: "r1",
    tier: 1,
    active,
    topic: "",
    summary: "covered region",
    directMessageIds: effectiveMessageIds,
    effectiveMessageIds,
    directBlockIds: [],
    compressedTokens: 0,
    createdAt: Date.now(),
    survivedCount: 0,
    generation: "young",
  };
}

function spans(ranges: { startRef: string; endRef: string }[]): [string, string][] {
  return ranges.map((r) => [r.startRef, r.endRef]);
}

test("covered-region hole splits the span instead of straddling the active block", () => {
  const { messages, state } = setup(["a", "b", "c", "d", "e"]); // m00001..m00005
  // 'c' (m00003) is folded into an ACTIVE block → it left the visible view.
  state.blocks = [coveredBlock(["c"])];
  const visible = [messages[0], messages[1], messages[3], messages[4]]; // a,b,d,e
  const { compressible } = buildCompressibleRanges(visible, state, config());
  // Must split at the covered hole (like a dead ref), NOT straddle m00001..m00005.
  assert.deepEqual(spans(compressible), [
    ["m00001", "m00002"],
    ["m00004", "m00005"],
  ]);
  // The second span opens right after the covered hole → must not re-merge.
  assert.equal(compressible[0]!.noMergeBefore, undefined);
  assert.equal(compressible[1]!.noMergeBefore, true);
});

test("covered-region hole is not bridged back by mergeRangesToThreshold", () => {
  const { messages, state } = setup(["a", "b", "c", "d", "e"]);
  state.blocks = [coveredBlock(["c"])];
  const visible = [messages[0], messages[1], messages[3], messages[4]];
  const { compressible } = buildCompressibleRanges(visible, state, config());
  const merged = mergeRangesToThreshold(compressible, 0);
  assert.deepEqual(spans(merged), [
    ["m00001", "m00002"],
    ["m00004", "m00005"],
  ]);
});

test("control: an INACTIVE block's messages stay bridged (not covered)", () => {
  const { messages, state } = setup(["a", "b", "c", "d", "e"]);
  // Same drop, but the block is INACTIVE → coveredMessageIds skips it → the
  // hole is not recorded → array adjacency bridges it (unchanged behavior).
  state.blocks = [coveredBlock(["c"], false)];
  const visible = [messages[0], messages[1], messages[3], messages[4]];
  const { compressible } = buildCompressibleRanges(visible, state, config());
  assert.deepEqual(spans(compressible), [["m00001", "m00005"]]);
});
