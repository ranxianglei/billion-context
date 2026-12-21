import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState, isLiveCheckpointCarrier, blockCoveredIds } from "../src/state.js";
import { prune } from "../src/prune.js";
import { assignRefs } from "../src/refs.js";
import { buildCompressibleRanges } from "../src/recommend.js";
import { buildStatusReport } from "../src/report.js";
import { hasUnrecoverableMediaPayload } from "../src/protected.js";
import { defaultCountTokens } from "../src/tokenize.js";
import type { Config, CoreMessage, CompressionBlock } from "../src/types.js";

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text };
}

/** #9062: ledgerSeq = arrival position; assignRefs mints the ref FROM the
 *  stamp, so the ref geometry (m000NNN == position) is unchanged. */
function stampLedger(messages: CoreMessage[]): void {
  messages.forEach((m, i) => {
    m.ledgerSeq = i + 1;
  });
}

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
      growthFloor: 6000,
      growthCap: 50000,
      minGrowthFloor: 5000,
      minGrowthRatio: 0.45,
      emergencyThresholdPct: 0.98,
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

const PAD = "x".repeat(1600);

// #2638 production geometry (full-log host): head block b1, then checkpoint
// carriers A/B/M22 declaring b1's summary, with b2/b3 folded over the raws
// BETWEEN the carriers (carriers carved out of coverage on purpose). The old
// selector advertised spans bridging those carriers; the apply side resolved
// them to zero foldable messages and threw every turn.
test("selector never advertises spans the apply side structurally rejects (#2638 repro)", () => {
  const core = createCore();
  const cfg = config();
  let state = createInitialState();
  const messages: CoreMessage[] = [
    msg("1", "user asks to refactor"),
    msg("2", "assistant plan", "assistant"),
    msg("3", "work detail", "assistant"),
    msg("4", "more work", "assistant"),
    msg("5", "user marker mid-block"),
    msg("6", "wrap up", "assistant"),
  ];
  stampLedger(messages);
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  let folded = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00006", summary: "head work" }],
    messages,
    state,
    config: cfg,
  });
  assert.equal(folded.result.errors.length, 0, folded.result.errors.join("; "));
  const b1 = folded.state.blocks[0]!.blockId;
  state = folded.state;

  messages.push({ ...msg("A", `[checkpoint ${b1}] ${PAD}`, "user"), summaryOfBlockId: b1 });
  for (let i = 8; i <= 16; i++)
    messages.push(msg(String(i), `mid message ${i}`, i % 2 ? "assistant" : "user"));
  messages.push({ ...msg("B", `[checkpoint ${b1}] ${PAD}`, "user"), summaryOfBlockId: b1 });
  for (let i = 18; i <= 21; i++)
    messages.push(msg(String(i), `mid tail ${i}`, "assistant"));
  stampLedger(messages);
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 7,
  }).map;
  folded = core.applyCompression({
    ranges: [{ startRef: "m00008", endRef: "m00021", summary: "mid work" }],
    messages,
    state,
    config: cfg,
  });
  assert.equal(folded.result.errors.length, 0, folded.result.errors.join("; "));
  assert.ok(
    folded.result.warnings.some((w) => /checkpoint/.test(w)),
    "carrier B must be carved out with a checkpoint warning",
  );
  state = folded.state;

  // #9062: the mid fold carved carrier B out of its span, so its coverage
  // has a hole and records NO interval (hole => no bounds). The dead-span
  // control below needs the 18..21 interior provably covered — give it its
  // own contiguous bounded fold.
  folded = core.applyCompression({
    ranges: [{ startRef: "m00018", endRef: "m00021", summary: "mid tail work" }],
    messages,
    state,
    config: cfg,
  });
  assert.equal(folded.result.errors.length, 0, folded.result.errors.join("; "));
  state = folded.state;

  messages.push({ ...msg("M22", `[checkpoint ${b1}] ${PAD}`, "user"), summaryOfBlockId: b1 });
  for (let i = 23; i <= 36; i++)
    messages.push(msg(String(i), `tail message ${i}`, i % 2 ? "assistant" : "user"));
  stampLedger(messages);
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 22,
  }).map;
  folded = core.applyCompression({
    ranges: [{ startRef: "m00023", endRef: "m00036", summary: "tail work" }],
    messages,
    state,
    config: cfg,
  });
  assert.equal(folded.result.errors.length, 0, folded.result.errors.join("; "));
  state = folded.state;

  // Fresh ordinary content arrives — something IS compressible again.
  for (let i = 37; i <= 40; i++)
    messages.push(msg(String(i), `fresh message ${i}`, "assistant"));
  stampLedger(messages);
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 37,
  }).map;

  // Steady state: three full turns through the pipeline. Every advertised
  // range must span no live carrier and must APPLY cleanly — the #2638
  // contract, checked per range instead of trusting one repro.
  for (let turn = 0; turn < 3; turn++) {
    const processed = core.processTurn({ messages, state, config: cfg, tokenCount: 70000 });
    state = processed.state;
    const ranges = processed.nudge?.compressibleRanges ?? [];
    assert.ok(ranges.length > 0, `turn ${turn}: fresh content must be advertised`);
    const pruned = prune(messages, state);
    const refIndex = new Map<string, number>();
    pruned.forEach((m, i) => {
      const ref = state.messageRefs.byRaw[m.id];
      if (ref && typeof ref === "string" && !ref.startsWith("BLOCKED"))
        refIndex.set(ref, i);
    });
    for (const range of ranges) {
      const lo = refIndex.get(range.startRef);
      const hi = refIndex.get(range.endRef);
      assert.notEqual(lo, undefined, `range start ${range.startRef} resolvable`);
      assert.notEqual(hi, undefined, `range end ${range.endRef} resolvable`);
      for (let i = lo!; i <= hi!; i++) {
        const m = pruned[i]!;
        assert.ok(
          !isLiveCheckpointCarrier(m, state),
          `advertised range ${range.startRef}..${range.endRef} spans live carrier ${m.id}`,
        );
      }
      const applied = core.applyCompression({
        ranges: [
          { startRef: range.startRef, endRef: range.endRef, summary: "steady-state fold" },
        ],
        messages,
        state: structuredClone(state),
        config: cfg,
      });
      assert.equal(
        applied.result.errors.length,
        0,
        `advertised range ${range.startRef}..${range.endRef} failed to apply: ${applied.result.errors.join("; ")}`,
      );
    }
  }

  // Negative control: the OLD advertised dead spans still fold nothing on
  // apply — #4521 renders them as the covered no-op (0 blocks, 0 errors,
  // warning naming the covering block), proving they were dead just the same.
  const deadSpan = core.applyCompression({
    ranges: [{ startRef: "m00017", endRef: "m00022", summary: "dead span" }],
    messages,
    state: structuredClone(state),
    config: cfg,
  });
  assert.equal(deadSpan.result.blocksCreated, 0);
  assert.equal(deadSpan.result.errors.length, 0);
  assert.equal(deadSpan.result.noop, true);
  assert.match(
    deadSpan.result.warnings.join(" "),
    /already covered by active block\(s\)|protected or filtered/,
    deadSpan.result.warnings.join("; "),
  );
  const loneCarrier = core.applyCompression({
    ranges: [{ startRef: "m00007", endRef: "m00007", summary: "lone carrier" }],
    messages,
    state: structuredClone(state),
    config: cfg,
  });
  assert.equal(loneCarrier.result.blocksCreated, 0);
  assert.equal(loneCarrier.result.errors.length, 0);
  assert.equal(loneCarrier.result.noop, true, "lone carrier folds nothing, as the no-op class");
});

test("buildCompressibleRanges treats a live carrier as a boundary; stale carriers fold", () => {
  const core = createCore();
  const cfg = config();
  let state = createInitialState();
  const messages = [
    msg("1", "q", "user"),
    msg("2", "a", "assistant"),
    msg("3", "b", "assistant"),
    msg("4", "c", "assistant"),
  ];
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  const folded = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: "s" }],
    messages,
    state,
    config: cfg,
  });
  const b1 = folded.state.blocks[0]!.blockId;
  state = folded.state;
  const carrier = { ...msg("6", `[checkpoint ${b1}] body`, "user"), summaryOfBlockId: b1 };
  messages.push(msg("5", "after block a", "assistant"), carrier, msg("7", "after block b", "assistant"), msg("8", "after block c", "assistant"));
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 5,
  }).map;
  const carrierIdx = messages.findIndex((m) => m.id === "6");

  assert.ok(isLiveCheckpointCarrier(carrier, state));
  const live = buildCompressibleRanges(messages, state, cfg, undefined);
  assert.equal(live.compressible.length, 2, JSON.stringify(live.compressible));
  for (const r of live.compressible) {
    assert.ok(
      !(r.startIndex <= carrierIdx && carrierIdx <= r.endIndex),
      `live carrier must not sit inside advertised range ${r.startRef}..${r.endRef}`,
    );
  }

  const stale = structuredClone(state);
  for (const block of stale.blocks) if (block.blockId === b1) block.active = false;
  assert.ok(!isLiveCheckpointCarrier(carrier, stale));
  const staleRanges = buildCompressibleRanges(messages, stale, cfg, undefined);
  assert.ok(
    staleRanges.compressible.some(
      (r) => r.startIndex <= carrierIdx && carrierIdx <= r.endIndex,
    ),
    "stale carrier folds like an ordinary message",
  );
});

// #2607 landed on master during review of this PR and split media handling:
// archivable inline media folds like text (restorable via decompress({
// imageRef })); only unrecoverable payloads keep the #1188 never-fold
// exemption, enforced by filterProtectedToolMessages. Pin both directions so
// neither regresses — this PR's original blanket carve was dropped on rebase
// because it would have re-pinned archivable media against #2607.
test("archivable and ref-based media fold like text; only refless payloads stay pinned (#2607/#5620)", () => {
  const core = createCore();
  const cfg = config();
  const state = createInitialState();
  const archivable = { ...msg("MA", "see image"), imageBase64: "aGVsbG8=" };
  const refBased = {
    ...msg("RB", "remote shot"),
    rawOpenaiContent: { type: "image_url", image_url: { url: "https://example.com/shot.png" } },
  };
  const refless = {
    ...msg("MU", "opaque blob"),
    rawOpenaiContentParts: [{ type: "mystery", blob: "zzz" }],
  };
  const messages = [msg("x1", "text one", "assistant"), archivable, refBased, refless, msg("x2", "text two", "assistant")];
  // #9062: coverage is the rid interval. The four FOLDABLE rows carry the
  // ledger stamps (refs mint from the stamp, keeping the m00001..m00004
  // geometry); the refless payload stays UNSTAMPED — it is pinned out of the
  // fold, and a stamp on it would punch a hole in the interval (hole => no
  // bounds), making the covered span unprovable.
  messages[0]!.ledgerSeq = 1;
  messages[1]!.ledgerSeq = 2;
  messages[2]!.ledgerSeq = 3;
  messages[4]!.ledgerSeq = 4;
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
    isProtected: (m) => hasUnrecoverableMediaPayload(m),
  }).map;
  assert.equal(state.messageRefs.byRaw["MA"], "m00002");
  assert.equal(state.messageRefs.byRaw["RB"], "m00003", "#5620: ref-based media is citable");
  assert.equal(state.messageRefs.byRaw["MU"], "BLOCKED");
  const folded = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: "with media" }],
    messages,
    state,
    config: cfg,
  });
  assert.equal(folded.result.errors.length, 0, folded.result.errors.join("; "));
  assert.equal(folded.result.blocksCreated, 1);
  assert.ok(folded.result.warnings.some((w) => /unrecoverable media/.test(w)));
  const block = folded.state.blocks.find((b) => b.active)!;
  const covered = blockCoveredIds(messages, block);
  assert.ok(covered.has("x1"));
  assert.ok(covered.has("MA"), "archivable media folds like text");
  assert.ok(covered.has("RB"), "#5620: ref-based media folds");
  assert.ok(
    block.summary.includes("- https://example.com/shot.png"),
    "the re-access handle rides the stored summary (#5620)",
  );
  assert.ok(covered.has("x2"));
  assert.ok(!covered.has("MU"), "refless payload stays pinned");
});

// Partial-pair visibility (call visible, result covered) is UNREACHABLE
// through the pipeline today: prune's orphan stripping (stripOrphanedToolCalls
// drops any call whose result left the view) plus apply-side pair widening and
// the integrity gate keep pairs atomic end to end. The risk is structural —
// two screening sites judging two different array classes with nothing
// enforcing they agree. Pin the contract at the function level with a
// hand-crafted view pair: the judgment must flip with the array class, and
// the default (omitted source) must keep judging the passed array for
// external callers.
test("integrity withdrawal is judged on the original array class (#2663 facet 3)", () => {
  const cfg = config();
  const state = createInitialState();
  const original: CoreMessage[] = [
    { id: "R1", role: "assistant", contentType: "reasoning", text: "thinking hard" },
    { id: "C", role: "assistant", contentType: "tool-call", toolName: "read", toolCallId: "c1", text: "{}" },
    { id: "R", role: "tool", contentType: "tool-result", toolCallId: "c1", toolName: "read", text: "out" },
  ];
  const prunedLike: CoreMessage[] = [original[0]!, original[1]!];
  original.forEach((m, i) => {
    m.ledgerSeq = i + 1;
  });
  state.messageRefs = assignRefs(original, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  const synthetic: CompressionBlock = {
    blockId: "b1",
    runId: "run-t4",
    tier: 1,
    summary: "covers the result only",
    startSeq: 3,
    endSeq: 3,
    directBlockIds: [],
    compressedTokens: 10,
    createdAt: Date.now(),
    survivedCount: 0,
    generation: "young",
    active: true,
  };
  state.blocks.push(synthetic);

  const callIdx = prunedLike.findIndex((m) => m.id === "C");
  const oldJudgment = buildCompressibleRanges(prunedLike, state, cfg, undefined);
  assert.ok(
    oldJudgment.compressible.some((r) => r.startIndex <= callIdx && r.endIndex >= callIdx),
    `view without the result cannot see the split pair: ${JSON.stringify(oldJudgment.compressible)}`,
  );

  const newJudgment = buildCompressibleRanges(prunedLike, state, cfg, undefined, undefined, original);
  for (const r of newJudgment.compressible) {
    assert.ok(
      !(r.startIndex <= callIdx && r.endIndex >= callIdx),
      `original-array judgment must screen the split-pair call: ${JSON.stringify(newJudgment.compressible)}`,
    );
  }

  const selfJudgment = buildCompressibleRanges(prunedLike, state, cfg, undefined, undefined, prunedLike);
  assert.deepEqual(selfJudgment, oldJudgment);
});

test("acp_status uncompressed rows never bridge across a live carrier", () => {
  const core = createCore();
  const cfg = config();
  let state = createInitialState();
  const messages = [
    msg("1", "q", "user"),
    msg("2", "a", "assistant"),
    msg("3", "b", "assistant"),
    msg("4", "c", "assistant"),
  ];
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  const folded = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: "s" }],
    messages,
    state,
    config: cfg,
  });
  const b1 = folded.state.blocks[0]!.blockId;
  state = folded.state;
  const carrier = { ...msg("6", `[checkpoint ${b1}] body`, "user"), summaryOfBlockId: b1 };
  messages.push(msg("5", "after block a", "assistant"), carrier, msg("7", "after block b", "assistant"), msg("8", "after block c", "assistant"));
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 5,
  }).map;

  const report = buildStatusReport(state, messages, defaultCountTokens, {
    scope: "uncompressed",
  });
  assert.ok(report.includes("m00006"), "carrier stays listed as visible mass");
  for (const line of report.split("\n")) {
    assert.ok(
      !(line.includes("m00005") && line.includes("m00007")),
      `row bridges across the live carrier: ${line}`,
    );
  }
});
