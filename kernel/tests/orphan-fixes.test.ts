import { test } from "node:test";
import assert from "node:assert/strict";
import { hideConsumedCompressCalls } from "../src/hide-consumed.js";
import { prune, SUMMARY_HEADER } from "../src/prune.js";
import { computeProtectedRefs } from "../src/recommend.js";
import { createInitialState } from "../src/state.js";
import type {
  Config,
  CoreMessage,
  CompressionState,
  CompressionBlock,
} from "../src/types.js";

function buildConfig(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
    nudge: {
      maxContextLimitPct: 0.9,
      minContextLimitPct: 0.45,
      frequency: 1,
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

function makeBlock(
  overrides: Partial<CompressionBlock> = {},
): CompressionBlock {
  return {
    blockId: "b0",
    runId: "r0",
    tier: 1,
    summary: "Test summary",
    directBlockIds: [],
    createdAt: 0,
    survivedCount: 0,
    generation: "young",
    active: true,
    ...overrides,
  };
}

function makeMessages(n: number): CoreMessage[] {
  const msgs: CoreMessage[] = [];
  for (let i = 0; i < n; i++) {
    msgs.push({
      id: `m${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      contentType: "text",
      text: `Message ${i}`,
    });
  }
  return msgs;
}

// #9062: block coverage is a rid interval ONLY. Stamp ledgerSeq = 1-based
// position so preset {startSeq, endSeq} blocks cover exactly the intended
// messages; an unstamped message can never be covered.
function stampPositions(messages: CoreMessage[]): void {
  messages.forEach((m, i) => {
    if (m.ledgerSeq === undefined) m.ledgerSeq = i + 1;
  });
}

// ─── Bug 1: hideConsumedCompressCalls orphan ──────────────────────────────────

test("hideConsumedCompressCalls: RETAINS the tool-call AND tool-result as the summary carrier for an inactive (presence-lost) compress block (#8312)", () => {
  const messages: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "hi" },
    {
      id: "a1",
      role: "assistant",
      contentType: "tool-call",
      toolName: "compress",
      toolCallId: "call-old",
      text: '{"content":[{"startId":"m0","endId":"m2","summary":"old"}]}',
    },
    {
      id: "a1r",
      role: "user",
      contentType: "tool-result",
      toolName: "compress",
      toolCallId: "call-old",
      text: "Compressed",
    },
    { id: "u2", role: "user", contentType: "text", text: "next" },
  ];

  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      makeBlock({
        blockId: "b0",
        active: false,
        compressCallId: "call-old",
      }),
    ],
  };

  const result = hideConsumedCompressCalls(state, messages);

  // #8312: the compress call IS the summary carrier (its args carry the fold's
  // summary text; prune.ts #4311 skips the redundant block render while the
  // call is visible). Hiding a call whose block still exists is a one-way
  // ratchet — the next syncBlocks sees no visible compress call, drops its
  // freshFold exemption, and the block can never recover, stranding the
  // summary in a non-active block decompress refuses to read (#8319). Only
  // TRUE orphans (no block at all) are swept, so this pair stays.
  assert.equal(result.hidden, 0, "an inactive block's call is its carrier — not hidden");
  assert.equal(result.messages.length, 4, "call + result + both user messages remain");
  const ids = result.messages.map((m) => m.id);
  assert.ok(ids.includes("u1"), "first user message kept");
  assert.ok(ids.includes("u2"), "second user message kept");
  assert.ok(ids.includes("a1"), "compress tool-call retained as summary carrier");
  assert.ok(ids.includes("a1r"), "compress tool-result retained");
});

test("hideConsumedCompressCalls: keeps tool-call AND tool-result for active compress blocks", () => {
  const messages: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "hi" },
    {
      id: "a1",
      role: "assistant",
      contentType: "tool-call",
      toolName: "compress",
      toolCallId: "call-active",
      text: '{"content":[{"startId":"m0","endId":"m2","summary":"active"}]}',
    },
    {
      id: "a1r",
      role: "user",
      contentType: "tool-result",
      toolName: "compress",
      toolCallId: "call-active",
      text: "Compressed",
    },
  ];

  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      makeBlock({
        blockId: "b0",
        active: true,
        compressCallId: "call-active",
      }),
    ],
  };

  const result = hideConsumedCompressCalls(state, messages);

  assert.equal(result.hidden, 0, "nothing hidden for active blocks");
  assert.equal(result.messages.length, 3, "all messages kept");
});

// ─── Bug 2: prune stripOrphanedToolResults ────────────────────────────────────

test("prune: strips orphaned tool-result when tool-call is in compression range", () => {
  const messages: CoreMessage[] = [
    { id: "u0", role: "user", contentType: "text", text: "start" },
    { id: "a0", role: "assistant", contentType: "text", text: "ok" },
    { id: "u1", role: "user", contentType: "text", text: "read file" },
    {
      id: "a1",
      role: "assistant",
      contentType: "tool-call",
      toolName: "read",
      toolCallId: "call-1",
      text: '{"path":"foo.ts"}',
    },
    {
      id: "a1r",
      role: "user",
      contentType: "tool-result",
      toolName: "read",
      toolCallId: "call-1",
      text: "file contents here",
    },
    { id: "u2", role: "user", contentType: "text", text: "next task" },
  ];
  stampPositions(messages);

  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      makeBlock({
        blockId: "b0",
        // covers u1 (seq 3) and a1 (seq 4) — the old ["u1","a1"] id list
        startSeq: 3,
        endSeq: 4,
      }),
    ],
  };

  const result = prune(messages, state);

  const resultIds = result.map((m) => m.id);
  assert.ok(!resultIds.includes("a1"), "tool-call in range should be pruned");
  assert.ok(
    !resultIds.includes("a1r"),
    "orphaned tool-result should be stripped",
  );
  assert.ok(resultIds.includes("u0"), "first user message preserved");
  assert.ok(resultIds.includes("u2"), "message after range preserved");
});

test("prune: keeps tool-result when tool-call is OUTSIDE compression range", () => {
  const messages: CoreMessage[] = [
    { id: "u0", role: "user", contentType: "text", text: "start" },
    { id: "a0", role: "assistant", contentType: "text", text: "ok" },
    {
      id: "a1",
      role: "assistant",
      contentType: "tool-call",
      toolName: "read",
      toolCallId: "call-1",
      text: '{"path":"foo.ts"}',
    },
    {
      id: "a1r",
      role: "user",
      contentType: "tool-result",
      toolName: "read",
      toolCallId: "call-1",
      text: "file contents",
    },
  ];
  stampPositions(messages);

  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      makeBlock({
        blockId: "b0",
        // covers u0 (seq 1) only — a1/a1r stay outside the range
        startSeq: 1,
        endSeq: 1,
      }),
    ],
  };

  const result = prune(messages, state);

  const resultIds = result.map((m) => m.id);
  assert.ok(resultIds.includes("a1"), "tool-call kept (not in range)");
  assert.ok(resultIds.includes("a1r"), "tool-result kept (not orphaned)");
});

// ─── Protection tests ─────────────────────────────────────────────────────────

test("computeProtectedRefs: last visible user message is protected when preserveRecentMessages > 0", () => {
  const messages: CoreMessage[] = [
    { id: "u0", role: "user", contentType: "text", text: "first user" },
    ...makeMessages(20),
    {
      id: "uLast",
      role: "user",
      contentType: "text",
      text: "most recent user",
    },
    { id: "a1", role: "assistant", contentType: "text", text: "reply" },
    { id: "a2", role: "assistant", contentType: "text", text: "reply2" },
  ];

  const state: CompressionState = {
    ...createInitialState(),
    blocks: [],
    messageRefs: {
      byRaw: { u0: "m00001", uLast: "m00024", a1: "m00025", a2: "m00026" },
      byRef: {
        m00001: "u0",
        m00024: "uLast",
        m00025: "a1",
        m00026: "a2",
      },
      nextNum: 27,
    },
  };

  // Rule 3 follows preserveRecentMessages: with it > 0 the last user message
  // is protected regardless of distance from the tail.
  const config = buildConfig({
    preserveRecentMessages: 5,
    preserveRecentTokens: 0,
  });

  const protected_ = computeProtectedRefs(messages, state, config);

  assert.ok(
    protected_.has("m00024"),
    "last user message is protected when preserveRecentMessages > 0",
  );
});

test("computeProtectedRefs: first user message also gets protected by token zone when close", () => {
  const messages: CoreMessage[] = [
    { id: "u0", role: "user", contentType: "text", text: "first" },
    { id: "a0", role: "assistant", contentType: "text", text: "reply" },
  ];

  const state: CompressionState = {
    ...createInitialState(),
    blocks: [],
    messageRefs: {
      byRaw: { u0: "m00001", a0: "m00002" },
      byRef: { m00001: "u0", m00002: "a0" },
      nextNum: 3,
    },
  };

  const config = buildConfig({ preserveRecentTokens: 5000 });

  const protected_ = computeProtectedRefs(messages, state, config);

  assert.ok(protected_.has("m00001"), "first user message protected");
  assert.ok(protected_.has("m00002"), "assistant message protected");
});

test("prune: first user message pruned when covered (no duplication)", () => {
  const messages: CoreMessage[] = [
    {
      id: "u0",
      role: "user",
      contentType: "text",
      text: "critical first prompt",
    },
    { id: "a0", role: "assistant", contentType: "text", text: "reply" },
    { id: "u1", role: "user", contentType: "text", text: "second" },
    { id: "a1", role: "assistant", contentType: "text", text: "reply2" },
  ];
  stampPositions(messages);

  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      makeBlock({
        blockId: "b0",
        // covers u0 (seq 1), a0 (seq 2), u1 (seq 3) — a1 (seq 4) outside
        startSeq: 1,
        endSeq: 3,
      }),
    ],
  };

  const result = prune(messages, state);

  const resultIds = result.map((m) => m.id);
  assert.ok(
    resultIds.includes("u0"),
    "first user message always survives (even when covered — some providers reject 0-user)",
  );
  assert.ok(!resultIds.includes("a0"), "covered assistant message is pruned");
  assert.ok(!resultIds.includes("u1"), "covered second user message is pruned");
  assert.ok(
    resultIds.some((id) => id.startsWith("acp_summary_")),
    "summary is inserted",
  );
});
