import { test } from "node:test";
import assert from "node:assert/strict";
import { TurnStrategy } from "../src/turn-strategy.js";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { prune } from "../src/prune.js";
import type { Config, CoreMessage, CompressionBlock } from "../src/types.js";
import { defaultCountTokens } from "../src/tokenize.js";
import { refNumber } from "../src/recommend.js";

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

test("TurnStrategy + applyCompression: turn anchors are COVERED by the fold (Rule 4 removed), content becomes one summary", () => {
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
  // #9753 (owner directive 2026-12-31): Rule 4 (turn-anchor soft-zone
  // protection) was REMOVED. Turn anchors are no longer carved out by #3953 —
  // they are COVERED by the fold like any other message. The old assertion
  // ("all five anchors survive on the wire") encoded the removed behavior that
  // made user messages accumulate on the wire forever. The fold must now COVER
  // all five anchors (the prune wire may still pin the very first user message
  // as a prefix-cache anchor — that is a prune placement detail, not protection).
  const block = result.state.blocks.find((b) => b.active);
  const anchorsCovered = ["u1", "u2", "u3", "u4", "u5"].filter((id) =>
    block?.effectiveMessageIds.includes(id),
  );
  assert.equal(
    anchorsCovered.length,
    5,
    "all five turn anchors must be COVERED by the fold (Rule 4 removed), got: " +
      JSON.stringify(block?.effectiveMessageIds),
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

// --- pressure-driven chunking (#9753): the pressure value decides block count;
// "group several turns" and "split one big turn" are the SAME accumulation path.

test("TurnStrategy: pressure value groups small turns (target 15 tokens, five 6-token turns -> 2 ranges)", () => {
  const messages = fiveTurns(); // each turn = "question one"(12ch->3tok) + "answer one"(10ch->3tok) = 6 tokens
  const state = assignAll(messages);
  const proposal = new TurnStrategy().propose({
    view: { messages, blocks: [] },
    state,
    config: config({ turnAligned: true }),
    countTokens: defaultCountTokens,
    pressureTarget: 15,
  });
  const groups = proposal.contextRanges.compressible;
  assert.equal(
    groups.length,
    2,
    "5 turns @6 tokens, target 15 => 2 groups (3 turns then 2 turns), got " +
      groups.length,
  );
  assert.equal(groups[0]!.startRef, "m00001", "group 1 starts at the first anchor");
  assert.equal(
    groups[1]!.startRef,
    "m00007",
    "group 2 starts at the 4th turn's anchor (u4)",
  );
});

test("TurnStrategy: an oversized turn splits into multiple blocks (same code path)", () => {
  // One turn: anchor u1("q"->1tok) + three 30-char assistant messages (8tok each) = 25 tokens.
  const messages: CoreMessage[] = [
    msg("u1", "q"),
    msg("a1", "x".repeat(30), "assistant"),
    msg("a2", "y".repeat(30), "assistant"),
    msg("a3", "z".repeat(30), "assistant"),
  ];
  const state = assignAll(messages);
  const proposal = new TurnStrategy().propose({
    view: { messages, blocks: [] },
    state,
    config: config({ turnAligned: true }),
    countTokens: defaultCountTokens,
    pressureTarget: 12,
  });
  const groups = proposal.contextRanges.compressible;
  assert.equal(
    groups.length,
    2,
    "25-token turn @ target 12 => 2 pieces, got " + groups.length,
  );
  assert.equal(
    groups[0]!.startRef,
    "m00001",
    "first piece starts at the turn anchor",
  );
  assert.equal(
    groups[1]!.startRef,
    "m00004",
    "second piece is pure content (a3), no anchor",
  );
});

test("TurnStrategy: pressure value drives an end-to-end oversized-turn fold (anchor survives, 2 summaries)", () => {
  const messages: CoreMessage[] = [
    msg("u1", "q"),
    msg("a1", "x".repeat(30), "assistant"),
    msg("a2", "y".repeat(30), "assistant"),
    msg("a3", "z".repeat(30), "assistant"),
  ];
  const state = assignAll(messages);
  const proposal = new TurnStrategy().propose({
    view: { messages, blocks: [] },
    state,
    config: config({ turnAligned: true }),
    countTokens: defaultCountTokens,
    pressureTarget: 12,
  });
  assert.equal(proposal.ranges.length, 2, "need both pieces to fold");
  const core = createCore();
  const result = core.applyCompression({
    ranges: proposal.ranges.map((r) => ({
      startRef: r.startRef,
      endRef: r.endRef,
      summary: "piece recap",
      topic: "big turn",
    })),
    messages,
    state,
    config: config({ turnAligned: true }),
  });
  assert.equal(result.result.errors.length, 0, "fold must not error");
  const pruned = prune(messages, result.state);
  const ids = pruned.map((m) => m.id);
  assert.ok(
    ids.includes("u1"),
    "the turn anchor (u1) must survive — prune first-user pin keeps it; got " +
      JSON.stringify(ids),
  );
  const carriers = ids.filter((id) => id.startsWith("acp_summary_"));
  assert.equal(
    carriers.length,
    2,
    "the oversized turn folds into 2 summary blocks (one per piece), got: " +
      JSON.stringify(ids),
  );
  const contentSurvivors = ids.filter((id) => /^a\d$/.test(id));
  assert.equal(
    contentSurvivors.length,
    0,
    "all turn content folds away, got: " + JSON.stringify(ids),
  );
});


// --- #9753 straddle safety: a turn span must split at a covered hole (an
// already-folded block) instead of straddling it. This is the TurnStrategy
// counterpart of covered-region-straddle.test.ts (which covers the legacy
// MessageRangeStrategy). Without the hole check, buildSpanRanges would emit one
// range spanning the covered ref and applyCompression would absorb the nested
// block at outputTier 1 ("t1 eats t1").

function coveredBlock(effectiveMessageIds: string[]): CompressionBlock {
  return {
    blockId: "b1",
    runId: "r1",
    tier: 1,
    active: true,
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

test("TurnStrategy: a turn span splits at a covered hole instead of straddling the active block", () => {
  // u1(anchor) a1 a2 a3 u2(anchor). 'a2' (m00003) is folded into an ACTIVE
  // block, so it left the visible array — its ref stays assigned (a ref-map
  // hole with no array-index gap). TurnStrategy must NOT bridge it.
  const messages: CoreMessage[] = [
    msg("u1", "q1"),
    msg("a1", "x".repeat(50), "assistant"),
    msg("a2", "x".repeat(50), "assistant"),
    msg("a3", "x".repeat(50), "assistant"),
    msg("u2", "q2"),
  ];
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  state.blocks = [coveredBlock(["a2"])];
  // Visible view: a2 removed; refs m00001..m00005 stay assigned.
  const visible = [messages[0], messages[1], messages[3], messages[4]]; // u1,a1,a3,u2
  const proposal = new TurnStrategy().propose({
    view: { messages: visible, blocks: state.blocks },
    state,
    config: config({ turnAligned: true }),
    countTokens: defaultCountTokens,
  });
  const ranges = proposal.contextRanges.compressible;
  // HARD property: no recommended range may span the covered m00003.
  for (const r of ranges) {
    const s = refNumber(r.startRef)!;
    const e = refNumber(r.endRef)!;
    assert.ok(
      !(s <= 3 && 3 <= e),
      "range " + r.startRef + "-" + r.endRef + " straddles covered m00003",
    );
  }
  // The span split at the hole: a range ends at m00002 (before) and one starts
  // at m00004 (after), rather than one range m00001..m00004.
  const pairs = ranges.map((r) => [r.startRef, r.endRef]);
  assert.ok(
    pairs.some(([s, e]) => s === "m00001" && e === "m00002"),
    "a sub-range must end before the hole: " + JSON.stringify(pairs),
  );
  assert.ok(
    pairs.some(([s]) => s === "m00004"),
    "a sub-range must start after the hole: " + JSON.stringify(pairs),
  );
});

test("TurnStrategy: no recommended range spans a compress carrier message (#9800 measure 3)", () => {
  // u1(anchor) a1 <carrier: tool-call tc1 + tool-result tc1> a2 u2(anchor).
  // The carrier is an ACTIVE block's summary carrier (the compress tool-call
  // exchange tc1, carried on b1.compressCallId). It is visible in the flow, so
  // measure 3 must make it a HOLE: no turn-aligned range may span it, because
  // folding it would delete the summary from the flow table.
  const messages: CoreMessage[] = [
    msg("u1", "q1"),
    msg("a1", "x".repeat(50), "assistant"),
    { id: "carrierCall", role: "assistant", contentType: "tool-call", toolCallId: "tc1", toolName: "compress", text: "the summary" },
    { id: "carrierResult", role: "tool", contentType: "tool-result", toolCallId: "tc1", text: "ok" },
    msg("a2", "x".repeat(50), "assistant"),
    msg("u2", "q2"),
  ];
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  const carrier: CompressionBlock = {
    ...coveredBlock(["foldedX"]),
    compressCallId: "tc1",
  };
  state.blocks = [carrier];
  const proposal = new TurnStrategy().propose({
    view: { messages, blocks: state.blocks },
    state,
    config: config({ turnAligned: true }),
    countTokens: defaultCountTokens,
  });
  const ranges = proposal.contextRanges.compressible;
  assert.ok(ranges.length >= 1, "fixture must produce at least one range (non-vacuous)");
  // HARD property: no recommended range may span the carrier (m00003 / m00004).
  for (const r of ranges) {
    const s = refNumber(r.startRef)!;
    const e = refNumber(r.endRef)!;
    assert.ok(
      !(s <= 3 && 3 <= e),
      "range " + r.startRef + "-" + r.endRef + " straddles carrier m00003",
    );
    assert.ok(
      !(s <= 4 && 4 <= e),
      "range " + r.startRef + "-" + r.endRef + " straddles carrier m00004",
    );
  }
});

// --- #9825: mid-hole orphans. When the only user turn is folded its anchor is
// covered, so classifyTurnMessages finds NO visible anchor. The uncovered
// assistant/tool tail that follows is then stranded by an empty proposal — it
// is never recommended and accumulates on the wire forever (the live-session
// "compression gaps"). TurnStrategy must reclaim it.

test("TurnStrategy: orphaned assistant tail with no visible anchor is reclaimed, not stranded (#9825)", () => {
  const messages: CoreMessage[] = [
    msg("u1", "question one"),                      // m00001 (anchor)
    msg("a1", "x".repeat(50), "assistant"),         // m00002
    msg("a2", "y".repeat(50), "assistant"),         // m00003
    msg("a3", "z".repeat(50), "assistant"),         // m00004 (orphan tail)
    msg("a4", "w".repeat(50), "assistant"),         // m00005 (orphan tail)
  ];
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  // Turn 1 (u1 + a1 + a2) is folded into an active block; its anchor u1 is
  // covered. a3/a4 are an uncovered continuation with NO new user message.
  state.blocks = [coveredBlock(["u1", "a1", "a2"])];
  // Visible view: u1, a1, a2 removed (covered); a3, a4 remain — no user msg.
  const visible = [messages[3], messages[4]];
  const proposal = new TurnStrategy().propose({
    view: { messages: visible, blocks: state.blocks },
    state,
    config: config({ turnAligned: true }),
    countTokens: defaultCountTokens,
  });
  const ranges = proposal.contextRanges.compressible;
  const coveredRefs = new Set<string>();
  for (const r of ranges) {
    const s = refNumber(r.startRef)!;
    const e = refNumber(r.endRef)!;
    for (let i = s; i <= e; i++)
      coveredRefs.add("m" + String(i).padStart(5, "0"));
  }
  assert.ok(
    coveredRefs.has("m00004"),
    "orphan tail a3 (m00004) must be reclaimed, got " +
      JSON.stringify(ranges.map((r) => [r.startRef, r.endRef])),
  );
  assert.ok(
    coveredRefs.has("m00005"),
    "orphan tail a4 (m00005) must be reclaimed, got " +
      JSON.stringify(ranges.map((r) => [r.startRef, r.endRef])),
  );
  // The post-screen product (proposal.ranges — what the host actually
  // consumes) must carry the orphans too, not just the pre-screen
  // contextRanges. If screening ever drops the orphan tail, this fails.
  const productRefs = new Set<string>();
  for (const r of proposal.ranges) {
    const s = refNumber(r.startRef)!;
    const e = refNumber(r.endRef)!;
    for (let i = s; i <= e; i++)
      productRefs.add("m" + String(i).padStart(5, "0"));
  }
  assert.ok(
    productRefs.has("m00004") && productRefs.has("m00005"),
    "post-screen ranges must reclaim the orphan tail, got " +
      JSON.stringify(proposal.ranges.map((r) => [r.startRef, r.endRef])),
  );
});

test("TurnStrategy: no-anchor orphan tail chunks under pressure (#9825)", () => {
  // Three orphan assistants, no user message → no anchor → synthetic-turn path.
  // pressureTarget exercises the chunking branch (not the degenerate single
  // span that minCompressRange=0 alone hits).
  const messages: CoreMessage[] = [
    msg("a1", "x".repeat(30), "assistant"), // m00001 (~8 tokens)
    msg("a2", "y".repeat(30), "assistant"), // m00002
    msg("a3", "z".repeat(30), "assistant"), // m00003
  ];
  const state = assignAll(messages);
  const proposal = new TurnStrategy().propose({
    view: { messages, blocks: [] },
    state,
    config: config({ turnAligned: true }),
    countTokens: defaultCountTokens,
    pressureTarget: 12,
  });
  const groups = proposal.contextRanges.compressible;
  assert.ok(
    groups.length > 1,
    "~24-token orphan tail @ target 12 must split into 2+ ranges, got " +
      JSON.stringify(groups.map((r) => [r.startRef, r.endRef])),
  );
  // Every orphan covered exactly once — no straddle, no gap.
  const seen = new Set<string>();
  for (const r of groups) {
    const s = refNumber(r.startRef)!;
    const e = refNumber(r.endRef)!;
    for (let i = s; i <= e; i++) {
      const id = "m" + String(i).padStart(5, "0");
      assert.ok(!seen.has(id), "no message may appear in two ranges: " + id);
      seen.add(id);
    }
  }
  assert.ok(
    seen.has("m00001") && seen.has("m00002") && seen.has("m00003"),
    "all orphans must be reclaimed, got " +
      JSON.stringify(groups.map((r) => [r.startRef, r.endRef])),
  );
});

// --- #9825 follow-up: the empty-anchor scenario must be explicitly diagnosed.
// Before this, the #7791 funnel-zero warn (compress.ts) was the ONLY channel that
// named "the recommendation funnel produced nothing", and it requires mergedUnits>0.
// A view with NO visible turn anchor (every user turn folded/covered) produced an
// empty proposal whose mergedUnits is [] until the #9825 reclaim, so the host only
// ever saw "no ranges" with the degenerate state never named — a silent failure.
// TurnStrategy must now emit its own budgeted diagnostic naming the condition.

test("TurnStrategy: empty-anchor scenario emits an explicit diagnostic instead of failing silently (#9825 follow-up)", () => {
  // Three orphan assistants, no user message -> no visible turn anchor -> the
  // #9825 synthetic-turn reclaim runs. The diagnostic must NAME this state.
  const messages: CoreMessage[] = [
    msg("a1", "x".repeat(30), "assistant"), // m00001
    msg("a2", "y".repeat(30), "assistant"), // m00002
    msg("a3", "z".repeat(30), "assistant"), // m00003
  ];
  const state = assignAll(messages);
  const warnings: string[] = [];
  const proposal = new TurnStrategy().propose({
    view: { messages, blocks: [] },
    state,
    config: config({ turnAligned: true }),
    countTokens: defaultCountTokens,
    warn: (m: string) => {
      warnings.push(m);
    },
  });
  const diag = warnings.filter((w) => w.includes("no visible turn anchor"));
  assert.ok(
    diag.length >= 1,
    "empty-anchor view must emit an explicit diagnostic, got " +
      JSON.stringify(warnings),
  );
  assert.ok(
    diag[0].includes("#9825"),
    "diagnostic must reference the #9825 synthetic-turn reclaim, got " + diag[0],
  );
  // Additive: the reclaim itself must still run (the diagnostic changes no behavior).
  const groups = proposal.contextRanges.compressible;
  assert.ok(
    groups.length >= 1,
    "empty-anchor reclaim must still produce ranges, got " +
      JSON.stringify(groups.map((r) => [r.startRef, r.endRef])),
  );
});

test("TurnStrategy: empty-anchor diagnostic is budgeted (first 5 verbatim, then every 50th)", () => {
  // propose runs every compression pass; a session whose only user turn was folded
  // stays anchor-less for many turns, so the diagnostic must not flood. Budget:
  // hits 1..5 verbatim, 6..49 silent, hit 50 fires. Assert the EXACT placement,
  // not just the aggregate count, so a wrong boundary that fires on hits 1..6
  // (and would also total 6) is caught — the 5/50 boundary is the substance here.
  const diagSink: string[] = [];
  const warn = (m: string) => {
    diagSink.push(m);
  };
  const firedAt: number[] = [];
  for (let i = 0; i < 55; i++) {
    const msgs: CoreMessage[] = [
      msg("a1", "x".repeat(30), "assistant"),
      msg("a2", "y".repeat(30), "assistant"),
      msg("a3", "z".repeat(30), "assistant"),
    ];
    const st = assignAll(msgs);
    const before = diagSink.length;
    new TurnStrategy().propose({
      view: { messages: msgs, blocks: [] },
      state: st,
      config: config({ turnAligned: true }),
      countTokens: defaultCountTokens,
      warn,
    });
    if (diagSink.length > before) firedAt.push(i);
  }
  assert.deepEqual(
    firedAt,
    [0, 1, 2, 3, 4, 49],
    "budget must fire at hits 1..5 and hit 50 (0-based call idx 0..4,49), got " +
      JSON.stringify(firedAt),
  );
});

test("TurnStrategy: empty-anchor diagnostic budget is per-sink, not shared (#8016)", () => {
  // The budget counter is keyed by sink (WeakMap) precisely so two cores in one
  // process do not share — and starve each other's — budget (the #8016 regression:
  // a module-global counter made a busy core exhaust the budget and silence a
  // sibling core). Two INDEPENDENT sinks each run 55 calls; each must get its own
  // full budget of 6. A shared/global counter would starve the second sink.
  const runOnce = (): number => {
    const sink: string[] = [];
    const warn = (m: string) => {
      sink.push(m);
    };
    for (let i = 0; i < 55; i++) {
      const msgs: CoreMessage[] = [
        msg("a1", "x".repeat(30), "assistant"),
        msg("a2", "y".repeat(30), "assistant"),
        msg("a3", "z".repeat(30), "assistant"),
      ];
      const st = assignAll(msgs);
      new TurnStrategy().propose({
        view: { messages: msgs, blocks: [] },
        state: st,
        config: config({ turnAligned: true }),
        countTokens: defaultCountTokens,
        warn,
      });
    }
    return sink.filter((w) => w.includes("no visible turn anchor")).length;
  };
  const a = runOnce();
  const b = runOnce();
  assert.equal(a, 6, "first sink must get its own full budget, got " + a);
  assert.equal(b, 6, "second sink must NOT be starved by the first, got " + b);
});

test("TurnStrategy: empty-anchor diagnostic does NOT fire when a turn anchor is visible", () => {
  // fiveTurns() has user messages (anchors) -> the normal turn path runs, so the
  // empty-anchor diagnostic must stay silent (no false positives on healthy views).
  const messages = fiveTurns();
  const state = assignAll(messages);
  const warnings: string[] = [];
  new TurnStrategy().propose({
    view: { messages, blocks: [] },
    state,
    config: config({ turnAligned: true }),
    countTokens: defaultCountTokens,
    warn: (m: string) => {
      warnings.push(m);
    },
  });
  assert.ok(
    !warnings.some((w) => w.includes("no visible turn anchor")),
    "anchored view must not emit the no-anchor diagnostic, got " +
      JSON.stringify(warnings),
  );
});
