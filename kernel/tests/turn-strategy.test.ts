import { test } from "node:test";
import assert from "node:assert/strict";
import { TurnStrategy } from "../src/turn-strategy.js";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { prune } from "../src/prune.js";
import type { Config, CoreMessage } from "../src/types.js";
import { defaultCountTokens } from "../src/tokenize.js";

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
  } as Config;
}

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text };
}

function assignAll(messages: CoreMessage[]) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  return state;
}

// Five clean turns: each [user(anchor), assistant(content)].
function fiveTurns(): CoreMessage[] {
  return [
    msg("u1", "question one"),
    msg("a1", "answer one", "assistant"),
    msg("u2", "question two"),
    msg("a2", "answer two", "assistant"),
    msg("u3", "question three"),
    msg("a3", "answer three", "assistant"),
    msg("u4", "question four"),
    msg("a4", "answer four", "assistant"),
    msg("u5", "question five"),
    msg("a5", "answer five", "assistant"),
  ];
}

test("TurnStrategy: proposes a turn-aligned range starting at the first anchor", () => {
  const messages = fiveTurns();
  const state = assignAll(messages);
  const strategy = new TurnStrategy();
  const proposal = strategy.propose({
    view: { messages, blocks: [] },
    state,
    config: config({ turnAligned: true }),
    countTokens: defaultCountTokens,
  });
  assert.ok(
    proposal.contextRanges.compressible.length >= 1,
    "TurnStrategy must classify the turns into at least one compressible span",
  );
  assert.ok(
    proposal.ranges.length >= 1,
    "TurnStrategy must recommend at least one range",
  );
  // The recommended range must START at a turn anchor (m00001 = u1), so the
  // #3953 truncate-vs-carve decision sees a HEAD-protected message and CARVES
  // the anchors instead of truncating.
  const first = proposal.ranges[0]!;
  assert.equal(
    first.startRef,
    "m00001",
    "the turn-aligned range starts at the first turn anchor",
  );
});

test("TurnStrategy + applyCompression + prune: N anchors survive, content becomes one summary", () => {
  const messages = fiveTurns();
  const state = assignAll(messages);
  const strategy = new TurnStrategy();
  const proposal = strategy.propose({
    view: { messages, blocks: [] },
    state,
    config: config({ turnAligned: true }),
    countTokens: defaultCountTokens,
  });
  assert.ok(proposal.ranges.length >= 1, "need a recommended range to fold");
  const range = proposal.ranges[0]!;

  const core = createCore();
  const result = core.applyCompression({
    ranges: [
      {
        startRef: range.startRef,
        endRef: range.endRef,
        summary: "five-turn recap",
        topic: "five turns",
      },
    ],
    messages,
    state,
    config: config({ turnAligned: true }),
  });
  assert.equal(result.result.errors.length, 0, "fold must not error");

  const pruned = prune(messages, result.state);
  const ids = pruned.map((m) => m.id);
  const survivors = ids.filter((id) => /^u\d$/.test(id));
  assert.equal(
    survivors.length,
    5,
    "all five turn anchors (user messages) must survive the fold, got: " +
      JSON.stringify(ids),
  );
  // Grouping: the five turns fold into EXACTLY ONE summary block (not one per
  // turn). The arrangement (where the carrier lands relative to the anchors)
  // is experimental — only the counts are asserted here.
  const carriers = ids.filter((id) => id.startsWith("acp_summary_"));
  assert.equal(
    carriers.length,
    1,
    "the five turns must fold into exactly ONE summary (grouping), got: " +
      JSON.stringify(ids),
  );
  const contentSurvivors = ids.filter((id) => /^a\d$/.test(id));
  assert.equal(
    contentSurvivors.length,
    0,
    "turn content (assistant messages) must be folded away, got: " +
      JSON.stringify(ids),
  );
});
