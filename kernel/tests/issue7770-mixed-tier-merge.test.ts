import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState, blockCoveredIds } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { baseIdOf, isRenderedSummaryMessage } from "../src/prune.js";
import type { CompressionState, CoreMessage } from "../src/types.js";

// #7770: merging a tier-2 block with tier-1 content (e.g. compress range
// b3–b4 where b3 is already distilled) consumed only the target-tier block
// while the raw range union re-registered the surviving higher-tier block's
// ids into the NEW block's effectiveMessageIds. Two active blocks owned the
// same messages, the view rendered two adjacent summaries for one stretch of
// history, and the no-overlapping-active-siblings invariant stayed broken
// (no self-heal). Fix (owner policy 2026-11-29): mixed-tier ranges
// auto-split at the tier boundary — the higher-tier block stays active and
// UNCOVERED, the new block covers only the target-tier portion, and a
// soft "Auto-split at tier boundary" warning rides in the receipt (never a
// hard error; hard refusals stay reserved for protected-zone splits).

const config = defaultConfig(200_000, {
  preserveRecentMessages: 1,
  preserveRecentTokens: 0,
  tiers: { enabled: true, tier2Trigger: 2, tier3Trigger: 3 },
  compress: {
    minCompressRange: 100,
    maxSummaryLength: 20_000,
    minSummaryLength: 10,
  },
});

// #9062: hosts stamp every message with its ledgerSeq (the server-dispatched
// rid == ledger position); folds record their coverage as rid intervals
// derived from these stamps.
const messages: CoreMessage[] = Array.from({ length: 30 }, (_, i) => ({
  id: `m-${i}`,
  role: i % 2 ? "assistant" : "user",
  contentType: "text",
  text: `m${i} ` + "x".repeat(600),
  ledgerSeq: i + 1,
}));

function foldUpTo(b: number): CompressionState {
  const core = createCore();
  let state: CompressionState = createInitialState();
  state = core
    .processTurn({ messages, state, config, tokenCount: 1000, renderTags: "none" })
    .state;
  const ref = (id: string) => state.messageRefs.byRaw[id]!;
  const fold = (a: number, e: number, label: string) => {
    const res = core.applyCompression({
      ranges: [
        {
          startRef: ref(`m-${a}`),
          endRef: ref(`m-${e}`),
          summary: `${label} ` + "s".repeat(40),
        },
      ],
      messages,
      state,
      config,
    });
    assert.deepEqual(res.result.errors, []);
    state = res.state;
  };
  const merge = (a: string, e: string) => {
    const res = core.applyCompression({
      ranges: [
        {
          startRef: a,
          endRef: e,
          summary: `merge ${a}..${e} ` + "m".repeat(40),
        },
      ],
      messages,
      state,
      config,
    });
    assert.deepEqual(res.result.errors, []);
    state = res.state;
  };
  if (b >= 3) {
    fold(0, 4, "b1");
    fold(5, 9, "b2");
    merge("b1", "b2"); // b3: tier 2
  }
  if (b >= 4) fold(10, 14, "b4"); // tier 1
  return state;
}

function ownership(state: CompressionState): Map<string, string[]> {
  const owner = new Map<string, string[]>();
  for (const block of state.blocks) {
    if (!block.active) continue;
    // #9062: coverage is the rid interval — a block owns exactly the
    // messages whose ledgerSeq falls inside [startSeq, endSeq].
    for (const id of blockCoveredIds(messages, block))
      owner.set(id, [...(owner.get(id) ?? []), block.blockId]);
  }
  return owner;
}

test("#7770: tier-2 + tier-1 merge auto-splits at the tier boundary", () => {
  const state = foldUpTo(4);
  const core = createCore();
  const res = core.applyCompression({
    ranges: [
      {
        startRef: "b3",
        endRef: "b4",
        summary: "merge b3..b4 " + "m".repeat(40),
      },
    ],
    messages,
    state,
    config,
  });
  assert.deepEqual(res.result.errors, []);
  const next = res.state;

  // b3 survives at tier 2; b4 is consumed into the new block.
  const b3 = next.blocks.find((b) => b.blockId === "b3")!;
  const b4 = next.blocks.find((b) => b.blockId === "b4")!;
  const fresh = next.blocks.find((b) => b.blockId === "b5")!;
  assert.equal(b3.active, true, "b3 must stay active");
  assert.equal(b3.tier, 2);
  assert.equal(b4.active, false, "b4 (tier 1) must be consumed");
  assert.equal(fresh.active, true);

  // No id is owned by two active blocks, and b3's ids belong to b3 only.
  const owner = ownership(next);
  const doubled = [...owner.entries()].filter(([, list]) => list.length > 1);
  assert.deepEqual(
    doubled,
    [],
    `no active block may double-own an id: ${JSON.stringify(doubled.slice(0, 3))}`,
  );
  assert.deepEqual(
    [...blockCoveredIds(messages, fresh)].sort(),
    ["m-10", "m-11", "m-12", "m-13", "m-14"].sort(),
    "the new block covers only the tier-1 portion of the range",
  );
  assert.deepEqual(
    [...blockCoveredIds(messages, b3)].sort(),
    ["m-0", "m-1", "m-2", "m-3", "m-4", "m-5", "m-6", "m-7", "m-8", "m-9"].sort(),
  );

  // The receipt explains the split instead of failing silently.
  assert.ok(
    res.result.warnings.some(
      (w) =>
        w.startsWith("Auto-split at tier boundary:") &&
        w.includes("b3 (tier 2)") &&
        w.includes("b3..b4"),
    ),
    `expected the auto-split warning, got: ${JSON.stringify(res.result.warnings)}`,
  );

  // The view renders exactly one summary per covered stretch (m-0 excepted:
  // prune always keeps the session's FIRST user message raw and inserts the
  // summary before it — boundaries.ts visibleBlockAnchor rule).
  const run = core.processTurn({
    messages,
    state: next,
    config,
    tokenCount: 1000,
    renderTags: "none",
  });
  const covered = ownership(next);
  assert.deepEqual(
    run.messages
      .filter(
        (m) =>
          m.id !== "m-0" &&
          !isRenderedSummaryMessage(m) && covered.has(baseIdOf(m.id)),
      )
      .map((m) => m.id),
    [],
    "no raw message of an active block may render beside its summary",
  );
});

test("#7770: the same merge with reversed refs (b4–b3) auto-splits identically", () => {
  const state = foldUpTo(4);
  const core = createCore();
  const res = core.applyCompression({
    ranges: [
      {
        startRef: "b4",
        endRef: "b3",
        summary: "merge b4..b3 " + "m".repeat(40),
      },
    ],
    messages,
    state,
    config,
  });
  assert.deepEqual(res.result.errors, []);
  const next = res.state;
  const owner = ownership(next);
  const doubled = [...owner.entries()].filter(([, list]) => list.length > 1);
  assert.deepEqual(doubled, [], "reversed merge must not double-cover either block");
  const b3 = next.blocks.find((b) => b.blockId === "b3")!;
  assert.equal(b3.active, true);
  assert.ok(
    res.result.warnings.some((w) => w.startsWith("Auto-split at tier boundary:") && w.includes("b3 (tier 2)")),
    `expected the auto-split warning, got: ${JSON.stringify(res.result.warnings)}`,
  );
});

test("#7770: a plain range fully inside a kept higher-tier block span keeps the covered wording", () => {
  // b3 (tier 2) covers m-0..m-9. A plain m-ref range over its span now
  // strips b3's coverage out of the unit (auto-split) — the no-op receipt
  // must still name the "already covered by active block(s)" class, not
  // fall back to "protected or filtered".
  const state = foldUpTo(9);
  const core = createCore();
  const ref = (id: string) => state.messageRefs.byRaw[id]!;
  const res = core.applyCompression({
    ranges: [
      {
        startRef: ref("m-0"),
        endRef: ref("m-9"),
        summary: "plain " + "s".repeat(40),
      },
    ],
    messages,
    state,
    config,
  });
  assert.deepEqual(res.result.errors, []);
  assert.equal(res.result.noop, true);
  const folded = res.result.warnings.find((w) => w.includes("folded nothing"));
  assert.ok(
    folded?.includes("already covered by active block"),
    `expected the covered-by-blocks wording, got: ${JSON.stringify(res.result.warnings)}`,
  );
});
