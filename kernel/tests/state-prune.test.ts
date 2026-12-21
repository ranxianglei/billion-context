import { test } from "node:test";
import assert from "node:assert/strict";
import {
  activeBlocks,
  allocateBlockId,
  allocateRunId,
  blockById,
  coveredMessageIds,
  createInitialState,
  highestActiveTier,
  advanceSurvival,
} from "../src/state.js";
import { SUMMARY_HEADER, prune } from "../src/prune.js";
import { createCore, defaultConfig } from "../src/index.js";
import type {
  CompressionBlock,
  CompressionState,
  CoreMessage,
} from "../src/types.js";

function msg(id: string, role: CoreMessage["role"] = "user"): CoreMessage {
  return { id, role, contentType: "text", text: id };
}

// #9062: coverage keys on the rid interval, so the substrate carries a
// ledgerSeq (the rid). seqMsg stamps it; sub-id projections of one base share
// the base's seq on the egress plane (r<rid>#pN), exactly as the id model's
// base-id grouping implied.
function seqMsg(
  id: string,
  seq: number,
  role: CoreMessage["role"] = "user",
  extra: Partial<CoreMessage> = {},
): CoreMessage {
  return { id, role, contentType: "text", text: id, ledgerSeq: seq, ...extra };
}

function makeBlock(
  overrides: Partial<CompressionBlock> & { blockId: string },
): CompressionBlock {
  return {
    runId: "r1",
    tier: 1,
    summary: "summary",
    directBlockIds: [],
    createdAt: 0,
    survivedCount: 0,
    generation: "young",
    active: true,
    ...overrides,
  };
}

test("createInitialState returns empty state with id counters at 1", () => {
  const state = createInitialState();
  assert.deepEqual(state.blocks, []);
  assert.equal(state.nextBlockId, 1);
  assert.equal(state.nextRunId, 1);
  assert.equal(state.stats.tokensCompressed, 0);
});

test("allocateBlockId issues sequential ids and advances counter", () => {
  const state = createInitialState();
  assert.equal(allocateBlockId(state), "b1");
  assert.equal(allocateBlockId(state), "b2");
  assert.equal(state.nextBlockId, 3);
});

test("allocateRunId issues sequential ids", () => {
  const state = createInitialState();
  assert.equal(allocateRunId(state), "r1");
  assert.equal(allocateRunId(state), "r2");
});

test("blockById finds block by string id", () => {
  const state = createInitialState();
  state.blocks.push(makeBlock({ blockId: "b3" }));
  assert.equal(blockById(state, "b3")?.blockId, "b3");
  assert.equal(blockById(state, "b9"), undefined);
});

test("activeBlocks filters inactive", () => {
  const state = createInitialState();
  state.blocks.push(makeBlock({ blockId: "b1", active: true }));
  state.blocks.push(makeBlock({ blockId: "b2", active: false }));
  assert.equal(activeBlocks(state).length, 1);
});

test("coveredMessageIds unions active blocks' rid intervals (#9062)", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", startSeq: 1, endSeq: 2 }),
    makeBlock({ blockId: "b2", active: false, startSeq: 3, endSeq: 3 }),
    makeBlock({ blockId: "b3", startSeq: 4, endSeq: 5 }),
  );
  const messages = [
    seqMsg("m1", 1),
    seqMsg("m2", 2),
    seqMsg("m3", 3),
    seqMsg("m4", 4),
    seqMsg("m5", 5),
  ];
  // Active b1 [1,2] + b3 [4,5]; b2 is inactive. m3 (seq 3) falls in no active
  // interval, so it is not covered — the union skips the gap.
  assert.deepEqual(
    [...coveredMessageIds(state, messages)].sort(),
    ["m1", "m2", "m4", "m5"],
  );
});

test("coveredMessageIds covers nothing for an unproven block (#9062)", () => {
  const state = createInitialState();
  // No startSeq/endSeq: an unproven block covers nothing — there is no msgid
  // fallback.
  state.blocks.push(makeBlock({ blockId: "b1" }));
  const messages = [seqMsg("m1", 1), seqMsg("m2", 2)];
  assert.deepEqual([...coveredMessageIds(state, messages)], []);
});

test("highestActiveTier returns max tier among active blocks", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", tier: 1 }),
    makeBlock({ blockId: "b2", tier: 2, active: false }),
    makeBlock({ blockId: "b3", tier: 3 }),
  );
  assert.equal(highestActiveTier(state), 3);
});

test("advanceSurvival increments survivedCount and promotes past threshold", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", survivedCount: 4 }),
    makeBlock({ blockId: "b2", survivedCount: 1, active: false }),
  );
  advanceSurvival(state, 5);
  assert.equal(state.blocks[0]!.survivedCount, 5);
  assert.equal(state.blocks[0]!.generation, "old");
  assert.equal(state.blocks[1]!.survivedCount, 1);
});

test("prune returns messages unchanged when nothing is covered", () => {
  const state = createInitialState();
  const messages = [msg("a"), msg("b")];
  assert.deepEqual(prune(messages, state), messages);
});

test("prune removes covered messages and injects summary at anchor", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({
      blockId: "b1",
      summary: "the summary",
      startSeq: 2,
      endSeq: 3,
    }),
  );
  const messages = [
    seqMsg("m1", 1),
    seqMsg("m2", 2),
    seqMsg("m3", 3),
    seqMsg("m4", 4),
  ];
  const result = prune(messages, state);

  assert.equal(result.length, 3);
  assert.equal(result[0]!.id, "m1");
  assert.equal(result[1]!.id, "acp_summary_b1");
  assert.ok(result[1]!.text!.startsWith(SUMMARY_HEADER));
  assert.ok(result[1]!.text!.includes("the summary"));
  assert.equal(result[2]!.id, "m4");
});

test("prune: a block carrying carrierRid stamps its carrier with ledgerSeq (#9004)", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({
      blockId: "b1",
      summary: "the summary",
      startSeq: 2,
      endSeq: 3,
      carrierRid: 7,
    }),
  );
  const messages = [
    seqMsg("m1", 1),
    seqMsg("m2", 2),
    seqMsg("m3", 3),
    seqMsg("m4", 4),
  ];
  const result = prune(messages, state);
  const carrier = result.find((m) => m.id === "acp_summary_b1");
  assert.ok(carrier, "carrier injected");
  assert.equal(carrier.ledgerSeq, 7, "block.carrierRid stamped as the carrier's ledgerSeq");
});

test("prune: a block WITHOUT carrierRid renders a carrier with no ledgerSeq — legacy (#9004)", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({
      blockId: "b1",
      summary: "the summary",
      startSeq: 2,
      endSeq: 3,
    }),
  );
  const messages = [
    seqMsg("m1", 1),
    seqMsg("m2", 2),
    seqMsg("m3", 3),
    seqMsg("m4", 4),
  ];
  const result = prune(messages, state);
  const carrier = result.find((m) => m.id === "acp_summary_b1");
  assert.ok(carrier, "carrier injected");
  assert.equal(carrier.ledgerSeq, undefined, "no carrierRid → no ledgerSeq (a legacy block books fresh on its first record)");
});

test("prune preserves first user message even when covered", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", startSeq: 1, endSeq: 2 }),
  );
  const messages = [seqMsg("m1", 1, "user"), seqMsg("m2", 2), seqMsg("m3", 3)];
  const result = prune(messages, state, { injectSummaries: false });

  assert.equal(result.length, 2);
  assert.equal(result[0]!.id, "m1");
  assert.equal(result[1]!.id, "m3");
});

test("#3642: the first-user pin spans the opening wire message's whole core run", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", startSeq: 1, endSeq: 3 }),
  );
  // Canonical granularity splits one wire message into one core per part:
  // the opening message is a text + image core RUN sharing wireIndex 0;
  // m3 is a DIFFERENT wire user message. Everything is covered — the pin
  // must keep the whole opening run (image bytes included) and still let
  // the unrelated m3 fold away.
  const messages: CoreMessage[] = [
    seqMsg("m1", 1, "user", { wireIndex: 0 }),
    seqMsg("m2", 2, "user", { wireIndex: 0 }),
    seqMsg("m3", 3, "user", { wireIndex: 1 }),
    seqMsg("m4", 4, "assistant"),
  ];
  const result = prune(messages, state, { injectSummaries: false });

  assert.deepEqual(
    result.map((m) => m.id),
    ["m1", "m2", "m4"],
  );
});

test("#3642: kernel-rendered cores (no wireIndex) never extend the pin run", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", startSeq: 1, endSeq: 2 }),
  );
  const messages: CoreMessage[] = [
    seqMsg("m1", 1, "user", { wireIndex: 0 }),
    seqMsg("m2", 2, "user"),
    seqMsg("m3", 3, "assistant"),
  ];
  const result = prune(messages, state, { injectSummaries: false });

  assert.deepEqual(
    result.map((m) => m.id),
    ["m1", "m3"],
  );
});

test("prune without summary injection only removes covered messages", () => {
  const state = createInitialState();
  state.blocks.push(makeBlock({ blockId: "b1", startSeq: 2, endSeq: 2 }));
  const messages = [seqMsg("m1", 1), seqMsg("m2", 2), seqMsg("m3", 3)];
  const result = prune(messages, state, { injectSummaries: false });

  assert.deepEqual(
    result.map((m) => m.id),
    ["m1", "m3"],
  );
});

test("prune without summary injection keeps rendered copies of consumed blocks (#2733)", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", active: false, startSeq: 2, endSeq: 2 }),
    makeBlock({
      blockId: "b2",
      startSeq: 3,
      endSeq: 3,
      directBlockIds: ["b1"],
    }),
  );
  const rendered = msg("acp_summary_b1");
  const messages = [seqMsg("m1", 1), rendered, seqMsg("m4", 4)];
  const result = prune(messages, state, { injectSummaries: false });

  // No fresh render exists when injection is off, so the already-rendered
  // copy stays instead of being silently deleted.
  assert.deepEqual(
    result.map((m) => m.id),
    ["m1", "acp_summary_b1", "m4"],
  );
});

// #231 recorded sub-id projections (h_abc#r0) and matched them to the plain
// base id (h_abc) in the wire. On the egress plane those projections share the
// base's rid (r<rid>#pN), so one interval covers the whole family — the
// base-id matching is subsumed by interval membership. These tests pin that a
// single interval covers every projection sharing the base's seq, and that a
// distinct seq outside the interval is never covered.

test("prune covers the base id when the block interval holds its seq (#231)", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({
      blockId: "b1",
      summary: "subid summary",
      startSeq: 2,
      endSeq: 2,
    }),
  );
  const messages = [seqMsg("h_pre", 1), seqMsg("h_abc", 2), seqMsg("h_post", 3)];
  const result = prune(messages, state);

  assert.deepEqual(
    result.map((m) => m.id),
    ["h_pre", "acp_summary_b1", "h_post"],
  );
});

test("prune covers every sub-id projection sharing the base seq (#231)", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", startSeq: 2, endSeq: 2 }),
  );
  const messages = [
    seqMsg("h_pre", 1),
    seqMsg("h_abc#r0", 2),
    seqMsg("h_abc#call1", 2),
    seqMsg("h_post", 3),
  ];
  const result = prune(messages, state, { injectSummaries: false });

  assert.deepEqual(
    result.map((m) => m.id),
    ["h_pre", "h_post"],
  );
});

test("prune covers sibling sub-id projections of the same base (#231)", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", startSeq: 2, endSeq: 2 }),
  );
  const messages = [seqMsg("h_abc#call1", 2, "assistant"), seqMsg("h_post", 3)];
  const result = prune(messages, state, { injectSummaries: false });

  assert.deepEqual(
    result.map((m) => m.id),
    ["h_post"],
  );
});

test("prune does not cover a message whose seq falls outside the interval (#231)", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", startSeq: 2, endSeq: 2 }),
  );
  const messages = [seqMsg("h_abcde", 3), seqMsg("h_post", 4)];
  const result = prune(messages, state, { injectSummaries: false });

  assert.deepEqual(
    result.map((m) => m.id),
    ["h_abcde", "h_post"],
  );
});

test("prune anchors summary at the covered message's position (#231)", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({
      blockId: "b1",
      summary: "anchored",
      startSeq: 2,
      endSeq: 2,
    }),
  );
  const messages = [seqMsg("h_pre", 1), seqMsg("h_abc", 2), seqMsg("h_post", 3)];
  const result = prune(messages, state);

  assert.deepEqual(
    result.map((m) => m.id),
    ["h_pre", "acp_summary_b1", "h_post"],
  );
  assert.ok(result[1]!.text!.includes("anchored"));
});

test("prune orders multiple summaries by their anchor position", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", summary: "later", startSeq: 3, endSeq: 3 }),
    makeBlock({ blockId: "b2", summary: "earlier", startSeq: 2, endSeq: 2 }),
  );
  const messages = [
    seqMsg("u", 1, "user"),
    seqMsg("w", 2),
    seqMsg("x", 3),
    seqMsg("z", 4),
  ];
  const result = prune(messages, state);

  assert.equal(result[0]!.id, "u");
  assert.equal(result[1]!.id, "acp_summary_b2");
  assert.ok(result[1]!.text!.includes("earlier"));
  assert.equal(result[2]!.id, "acp_summary_b1");
  assert.ok(result[2]!.text!.includes("later"));
  assert.equal(result[3]!.id, "z");
});

// ─── #421: id-less host-shaped messages must not crash the pipeline ────────

test("processTurn tolerates id-less host-shaped messages (pre-#233 lenience, #421)", () => {
  // 0.0.90's syncBlocks fed message.id straight into baseIdOf → TypeError
  // for entries that every earlier release silently digested. Subid
  // coverage only applies to messages that actually carry a string id.
  const core = createCore();
  const config = defaultConfig(200000);
  const messages = Array.from({ length: 12 }, (_, i) =>
    i % 2 === 0
      ? {
          role: "user",
          content: { type: "text", text: "u" + i + " " + "lorem ".repeat(i % 7) },
        }
      : {
          role: "assistant",
          content: [{ type: "text", text: "a" + i + " " + "ipsum ".repeat(i % 5) }],
        },
  ) as never as Parameters<typeof core.processTurn>[0]["messages"];
  const turn = core.processTurn({
    messages,
    state: createInitialState(config),
    config,
    tokenCount: 90_000,
  });
  assert.ok(Array.isArray(turn.messages), "turn completes without throwing");
  assert.equal(turn.state.blocks.length, 0, "no blocks from a crash-free pass");
});

// #3641/#3640: unresolved summary anchors — the covered substrate is off the
// wire (host-native compaction, truncation, offload churn) — must never park
// at the very tail riding AFTER the user's newest question. The insertion
// point is the renovation zone (messages every upcoming turn rewrites
// anyway), so cache is unharmed, and the model answers the question first.
test("#3640: unresolved anchor parks BEFORE the newest user message, never at the tail", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", summary: "orphaned history summary", startSeq: 10, endSeq: 11 }),
  );
  const messages = [
    seqMsg("keep1", 1, "assistant"),
    seqMsg("keep2", 2, "assistant"),
    seqMsg("q", 3, "user"), // the newest question
  ];
  const result = prune(messages, state);
  const anchorIdx = result.findIndex((m) => m.id === "acp_summary_b1");
  const qIdx = result.findIndex((m) => m.id === "q");
  assert.ok(anchorIdx >= 0, "the orphaned summary still renders (snapshot survives)");
  assert.ok(qIdx > anchorIdx, "summary (idx " + anchorIdx + ") must precede the newest user turn (idx " + qIdx + ")");
});

test("#3641: no user turn on the wire → legacy tail placement preserved", () => {
  const state = createInitialState();
  state.blocks.push(
    makeBlock({ blockId: "b1", summary: "s", startSeq: 10, endSeq: 10 }),
  );
  const messages = [seqMsg("a1", 1, "assistant"), seqMsg("a2", 2, "assistant")];
  const result = prune(messages, state);
  assert.equal(result[result.length - 1]!.id, "acp_summary_b1",
    "assistant-only history keeps the pre-doctrine tail placement");
});
