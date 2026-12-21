import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCore,
  defaultConfig,
  defaultCountTokens,
  blockCoveredIds,
  type CoreMessage,
  type SessionState,
} from "../src/index.js";

function msg(
  id: string,
  text: string,
  overrides: Partial<CoreMessage> = {},
): CoreMessage {
  return {
    id,
    role: "user",
    contentType: "text",
    text,
    ...overrides,
  };
}

function toolCall(
  id: string,
  callId: string,
  toolName: string,
  args: string,
): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName,
    toolCallId: callId,
    text: args,
  };
}

function toolResult(id: string, callId: string, text: string): CoreMessage {
  return {
    id,
    role: "tool",
    contentType: "tool-result",
    toolCallId: callId,
    text,
  };
}

function setupRefs(
  messages: CoreMessage[],
  state: SessionState,
  config: ReturnType<typeof defaultConfig>,
): SessionState {
  const core = createCore();
  const result = core.processTurn({
    messages,
    state,
    config,
    tokenCount: 0,
    countTokens: defaultCountTokens,
  });
  return result.state;
}

const longText = "x".repeat(6000);
const validSummary = "x".repeat(60);

test("Bug 1: protected tool messages are filtered (no summary inflation)", () => {
  // Was: "maxSummaryLength enforced after appending protected content" — that
  // append-and-recheck behavior is gone. Protected messages are dropped from
  // the compressed set; the summary is exactly what the author wrote, so a
  // large protected tool output can never inflate/reject the summary.
  const core = createCore();
  // #9062: the protected pair sits AFTER the regular messages so the folded
  // set {a, d} is contiguous in ledger space — an interleaved protected pair
  // would leave a hole and no exact coverage interval could be recorded.
  // Messages carry their ledgerSeq (rid) stamps like production hosts.
  const messages: CoreMessage[] = [
    msg("a", longText),
    msg("d", longText),
    toolCall("b", "call1", "skill", '{"action":"read"}'),
    toolResult("c", "call1", "y".repeat(50000)),
  ].map((m, i) => ({ ...m, ledgerSeq: i + 1 }));
  const config = defaultConfig(200000, {
    protectedTools: ["skill"],
    compress: {
      minCompressRange: 0,
      maxSummaryLength: 100,
      minSummaryLength: 0,
    },
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
  });
  let state = setupRefs(
    messages,
    {
      blocks: [],
      prune: { byMessageId: {}, activeBlockIds: [] },
      messageRefs: { byRaw: {}, byRef: {} },
      nudge: {
        lastPerMessageNudgeTokens: 0,
        lastNudgeShownTokens: 0,
        pendingNudgeTurn: null,
        baselineTokens: 0,
      },
      stats: { totalTokensCompressed: 0 },
      compressionTiming: {},
    },
    config,
  );

  const result = core.applyCompression({
    // #9062: with ledgerSeq stamps the ref IS the seq. The protected pair
    // (b=BLOCKED at seq 3, c=protected result at seq 4) sits after the regular
    // messages, so the range m00001->m00004 spans a, d, c: c is filtered as
    // protected, b holds no ref, and the folded set {a, d} is the contiguous
    // interval [1, 2]. (The original dense-counter fixture packed a, c, d into
    // m00001..m00003; with stamps the same message set needs m00001..m00004.)
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: "short" }],
    messages,
    state,
    config,
    countTokens: defaultCountTokens,
  });

  assert.equal(
    result.result.blocksCreated,
    1,
    "compression succeeds — no length error",
  );
  assert.equal(result.result.errors.length, 0, "no errors");
  const block = result.state.blocks[0]!;
  assert.equal(block.summary, "short", "summary is exactly the author's text");
  const covered = blockCoveredIds(messages, block);
  assert.ok(!covered.has("b"), "protected skill call excluded");
  assert.ok(!covered.has("c"), "protected skill result excluded");
  assert.ok(covered.has("a"), "regular msg compressed");
  assert.ok(covered.has("d"), "regular msg compressed");
});

test("Bug 2: orphaned tool-call — protected call outside range, result inside", () => {
  const core = createCore();
  // #9062: stamped with ledgerSeq (rid) like production hosts. The protected
  // call 'a' is BLOCKED; the foldable span (c, d = seq 3, 4) is contiguous,
  // so the block records the exact interval [3, 4] and orphan 'b' (seq 2)
  // stays outside it.
  const messages: CoreMessage[] = [
    toolCall("a", "call1", "skill", '{"action":"git"}'),
    toolResult("b", "call1", "secret output"),
    msg("c", longText),
    msg("d", longText),
  ].map((m, i) => ({ ...m, ledgerSeq: i + 1 }));
  const config = defaultConfig(200000, {
    protectedTools: ["skill"],
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
  });
  let state = setupRefs(
    messages,
    {
      blocks: [],
      prune: { byMessageId: {}, activeBlockIds: [] },
      messageRefs: { byRaw: {}, byRef: {} },
      nudge: {
        lastPerMessageNudgeTokens: 0,
        lastNudgeShownTokens: 0,
        pendingNudgeTurn: null,
        baselineTokens: 0,
      },
      stats: { totalTokensCompressed: 0 },
      compressionTiming: {},
    },
    config,
  );

  // #9062: with ledgerSeq stamps the ref IS the seq — 'a' (protected skill
  // call) is BLOCKED and takes no ref, so refs are: b=m00002, c=m00003,
  // d=m00004 (m00001 is never allocated). The range m00002->m00004 covers the
  // same message set the original dense-counter range covered: b(result), c, d
  // — b's call 'a' is outside range.
  const result = core.applyCompression({
    ranges: [{ startRef: "m00002", endRef: "m00004", summary: validSummary }],
    messages,
    state,
    config,
    countTokens: defaultCountTokens,
  });

  assert.equal(result.result.blocksCreated, 1);
  const block = result.state.blocks[0]!;
  // b (the orphaned result of protected call 'a') should NOT be covered by
  // the block's rid interval (#9062: coverage is the interval, not an id list)
  assert.ok(!blockCoveredIds(messages, block).has("b"));
});

test("Bug 3: defaultConfig deep-merges nested config objects", () => {
  const config = defaultConfig(200000, {
    compress: { minSummaryLength: 100 },
  });
  // minSummaryLength overridden
  assert.equal(config.compress.minSummaryLength, 100);
  // Other compress fields preserved (not undefined)
  assert.equal(config.compress.minCompressRange, 5000);
  assert.equal(config.compress.maxSummaryLength, 20000);
});

test("Bug 4: assignRefsNode marks wildcard-matched tools as BLOCKED", () => {
  const core = createCore();
  const messages: CoreMessage[] = [
    msg("a", "hello"),
    toolCall("b", "call1", "skill-git-master", '{"action":"status"}'),
    msg("c", "world"),
  ];
  const config = defaultConfig(200000, {
    protectedTools: ["skill-*"],
  });
  const result = core.processTurn({
    messages,
    state: {
      blocks: [],
      prune: { byMessageId: {}, activeBlockIds: [] },
      messageRefs: { byRaw: {}, byRef: {} },
      nudge: {
        lastPerMessageNudgeTokens: 0,
        lastNudgeShownTokens: 0,
        pendingNudgeTurn: null,
        baselineTokens: 0,
      },
      stats: { totalTokensCompressed: 0 },
      compressionTiming: {},
    },
    config,
    tokenCount: 0,
    countTokens: defaultCountTokens,
  });

  assert.equal(result.state.messageRefs.byRaw["b"], "BLOCKED");
  assert.equal(result.state.messageRefs.byRaw["a"], "m00001");
  assert.equal(result.state.messageRefs.byRaw["c"], "m00002");
});

test("Bug 4: assignRefsNode marks predicate-matched tools as BLOCKED", () => {
  const core = createCore();
  const messages: CoreMessage[] = [
    msg("a", "hello"),
    toolCall("b", "call1", "custom-tool", '{"path":"/secret/.env"}'),
    msg("c", "world"),
  ];
  const config = defaultConfig(200000, {
    isToolProtected: (_toolName: string, toolInputText?: string) =>
      !!toolInputText?.includes(".env"),
  });
  const result = core.processTurn({
    messages,
    state: {
      blocks: [],
      prune: { byMessageId: {}, activeBlockIds: [] },
      messageRefs: { byRaw: {}, byRef: {} },
      nudge: {
        lastPerMessageNudgeTokens: 0,
        lastNudgeShownTokens: 0,
        pendingNudgeTurn: null,
        baselineTokens: 0,
      },
      stats: { totalTokensCompressed: 0 },
      compressionTiming: {},
    },
    config,
    tokenCount: 0,
    countTokens: defaultCountTokens,
  });

  assert.equal(result.state.messageRefs.byRaw["b"], "BLOCKED");
  assert.equal(result.state.messageRefs.byRaw["a"], "m00001");
  assert.equal(result.state.messageRefs.byRaw["c"], "m00002");
});
