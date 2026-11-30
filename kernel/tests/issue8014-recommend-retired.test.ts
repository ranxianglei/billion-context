// The apply lane refuses a range that would consume a RETIRED block
// (compress.ts: "would consume retired block(s)" — its summary is out of the
// resident view by an explicit user decision). The recommend screen used to
// have no retired judgment at all, so it kept advertising a unit that apply is
// guaranteed to reject: the top recommendation failed every turn until the
// model restored the block by hand, violating the #3236 contract.
//
// Pinned here: with a retired block mid-history every advertised unit applies
// cleanly, at least one unit survives the screen (no over-drop), and the same
// corpus without the retire still advertises a unit spanning that stretch.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { retireBlocks } from "../src/block-ops.js";
import { markBlockRestoredInline } from "../src/decompress.js";
import { refToIndex } from "../src/refs.js";
import type { CompressionState, CoreMessage } from "../src/types.js";

const countTokens = (t: string) => Math.ceil(t.length / 4);

function corpus(): CoreMessage[] {
  return Array.from({ length: 36 }, (_, i) => ({
    id: `id${i}`,
    role: (i % 2 ? "assistant" : "user") as CoreMessage["role"],
    contentType: "text" as const,
    text: `message ${i} ` + "x".repeat(260),
  }));
}

function config() {
  return defaultConfig(200000, {
    preserveRecentMessages: 2,
    preserveRecentTokens: 0,
    blockOps: { enabled: true },
    tiers: { enabled: true, tier2Trigger: 2, tier3Trigger: 3 },
    compress: { minCompressRange: 150, maxSummaryLength: 20000, minSummaryLength: 10 },
  });
}

function seed(messages: CoreMessage[]): CompressionState {
  return createCore().processTurn({
    messages,
    state: createInitialState(),
    config: config(),
    tokenCount: 100,
  }).state;
}

function fold(
  core: ReturnType<typeof createCore>,
  messages: CoreMessage[],
  state: CompressionState,
  a: string,
  b: string,
  label: string,
): CompressionState {
  const r = core.applyCompression({
    ranges: [{ startRef: a, endRef: b, summary: `${label} ` + "s".repeat(60) }],
    messages,
    state,
    config: config(),
  });
  assert.equal(r.result.errors.length, 0, r.result.errors.join("; "));
  return r.state;
}

function threeBlocks(): { core: ReturnType<typeof createCore>; messages: CoreMessage[]; state: CompressionState } {
  const core = createCore();
  const messages = corpus();
  let state = seed(messages);
  const ref = (id: string) => state.messageRefs.byRaw[id]!;
  state = fold(core, messages, state, ref("id1"), ref("id5"), "b1");
  state = fold(core, messages, state, ref("id7"), ref("id11"), "b2");
  state = fold(core, messages, state, ref("id13"), ref("id17"), "b3");
  return { core, messages, state };
}

test("every advertised unit applies cleanly once a mid-history block is retired", () => {
  const { core, messages, state } = threeBlocks();
  retireBlocks(state, ["b2"]);
  const turn = core.processTurn({
    messages,
    state,
    config: config(),
    tokenCount: 9000,
    renderTags: "none",
  });
  const ranges = turn.nudge?.compressibleRanges ?? [];
  assert.ok(ranges.length > 0, "the screen must not wipe the whole funnel (over-drop)");
  for (const r of ranges) {
    const applied = core.applyCompression({
      ranges: [{ startRef: r.startRef, endRef: r.endRef, summary: "apply " + "s".repeat(60) }],
      messages,
      state: turn.state,
      config: config(),
    });
    assert.equal(
      applied.result.errors.length,
      0,
      `advertised ${r.startRef}..${r.endRef} failed to apply: ${applied.result.errors.join("; ")}`,
    );
  }
});

test("no advertised unit spans the retired block's ref span", () => {
  const { core, messages, state } = threeBlocks();
  const retired = state.blocks.find((b) => b.blockId === "b2")!;
  const refs = retired.effectiveMessageIds
    .map((id) => state.messageRefs.byRaw[id])
    .filter((r): r is string => !!r)
    .map((r) => refToIndex(r)!)
    .sort((a, b) => a - b);
  const lo = refs[0]!;
  const hi = refs[refs.length - 1]!;
  retireBlocks(state, ["b2"]);
  const ranges =
    core.processTurn({ messages, state, config: config(), tokenCount: 9000, renderTags: "none" })
      .nudge?.compressibleRanges ?? [];
  for (const r of ranges) {
    const a = refToIndex(r.startRef);
    const b = refToIndex(r.endRef);
    if (a === null || b === null) continue;
    assert.ok(
      !(a <= lo && b >= hi),
      `advertised ${r.startRef}..${r.endRef} spans the retired block (m${lo}..m${hi}) and can only be rejected`,
    );
  }
});

test("without the retire the same stretch stays advertised and applies", () => {
  const { core, messages, state } = threeBlocks();
  const b2 = state.blocks.find((b) => b.blockId === "b2")!;
  const refs = b2.effectiveMessageIds
    .map((id) => state.messageRefs.byRaw[id])
    .filter((r): r is string => !!r)
    .map((r) => refToIndex(r)!)
    .sort((a, b) => a - b);
  const lo = refs[0]!;
  const hi = refs[refs.length - 1]!;
  const ranges =
    core.processTurn({ messages, state, config: config(), tokenCount: 9000, renderTags: "none" })
      .nudge?.compressibleRanges ?? [];
  assert.ok(ranges.length > 0, "baseline corpus must advertise");
  const spanning = ranges.find((r) => {
    const a = refToIndex(r.startRef);
    const b = refToIndex(r.endRef);
    return a !== null && b !== null && a <= lo && b >= hi;
  });
  assert.ok(spanning, "the b2 stretch is foldable when b2 is not retired (control)");
  const applied = core.applyCompression({
    ranges: [{ startRef: spanning!.startRef, endRef: spanning!.endRef, summary: "ok " + "s".repeat(60) }],
    messages,
    state,
    config: config(),
  });
  assert.equal(applied.result.errors.length, 0, applied.result.errors.join("; "));
});

// Corner the original refold exception got wrong: a block that is BOTH retired
// AND restoredInline (full-log host). The unit spanning it also consumes a
// restored-inline neighbour, so evaluateRefold classifies it "refold" — the
// shape the exception let through. But apply's retired guard runs BEFORE its
// refold route (applySingleRange), so such a unit is guaranteed to be rejected:
// advertising it is the #3236 violation this fix exists to remove.
test("a retired+restoredInline block is not advertised either (no refold exception)", () => {
  const { core, messages, state } = threeBlocks();
  let s = markBlockRestoredInline(state, "b1").state;
  s = markBlockRestoredInline(s, "b2").state;
  retireBlocks(s, ["b2"]);
  const retired = s.blocks.find((b) => b.blockId === "b2")!;
  assert.equal(retired.retired, true);
  assert.equal(retired.restoredInline, true);
  const refs = retired.effectiveMessageIds
    .map((id) => s.messageRefs.byRaw[id])
    .filter((r): r is string => !!r)
    .map((r) => refToIndex(r)!)
    .sort((a, b) => a - b);
  const lo = refs[0]!;
  const hi = refs[refs.length - 1]!;
  const ranges =
    core.processTurn({ messages, state: s, config: config(), tokenCount: 9000, renderTags: "none" })
      .nudge?.compressibleRanges ?? [];
  for (const r of ranges) {
    const a = refToIndex(r.startRef);
    const b = refToIndex(r.endRef);
    if (a === null || b === null) continue;
    assert.ok(
      !(a <= lo && b >= hi),
      `advertised ${r.startRef}..${r.endRef} spans the retired+restoredInline block (m${lo}..m${hi}); apply's retired guard runs before its refold route, so it can only be rejected`,
    );
  }
});
