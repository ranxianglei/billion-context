// #2419: host-declared message-level hard protection (Config.isMessageProtected).
// The dsh skill catalog rides as an ordinary user-role text message and DSH
// never resends it while its fingerprint is unchanged — folding it loses skill
// visibility permanently. These tests pin the generic mechanism: any message
// matching the host predicate is excluded from compression exactly like a
// protectedTools hit, for every content type, in both the assignRefs path
// (BLOCKED ref — never advertised) and the applyCompression path (excluded
// from the block's coverage — stays visible).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { blockCoveredIds, createInitialState } from "../src/state.js";
import { assignRefs, BLOCKED_REF } from "../src/refs.js";
import { defaultConfig } from "../src/config.js";
import type { Config, CoreMessage } from "../src/types.js";

const CATALOG_MARKER = "\x3cavailable_skills\x3e";

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text };
}

function setupRefs(messages: CoreMessage[]) {
  const state = createInitialState();
  // #9062: coverage is a rid interval, not an id list — stamp each message's
  // ledgerSeq (its 1-based position) so a fold's direct set can prove an
  // exact [startSeq, endSeq]. Refs issue from the stamp (#4316).
  messages.forEach((m, i) => {
    m.ledgerSeq = i + 1;
  });
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  return state;
}

const longText = "x".repeat(6000);
const catalogText = `\x3csystem-reminder\x3e ${CATALOG_MARKER} skill-a: does A; skill-b: does B \x3c/system-reminder\x3e`;
const validSummary =
  "A meaningful summary that captures the key information of the compressed range including file paths and decisions.";

function cfg(overrides: Partial<Config> = {}): Config {
  return defaultConfig(200000, {
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    ...overrides,
  });
}

const catalogGuard = (m: CoreMessage) =>
  m.contentType === "text" && m.text?.includes(CATALOG_MARKER) === true;

test("isMessageProtected: predicate-protected user text message is excluded from the range", () => {
  const core = createCore();
  // #9062 layout: the protected message sits at the range HEAD so the
  // folded set {a, d} is contiguous (seq 2..3) and the block records the
  // exact interval [2,3] — catalog (seq 1) falls OUTSIDE it and stays visible.
  const messages = [
    msg("catalog", catalogText),
    msg("a", longText),
    msg("d", longText),
  ];
  const state = setupRefs(messages);
  const config = cfg({ isMessageProtected: catalogGuard });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00003", summary: validSummary }],
    messages,
    state,
    config,
  });

  assert.equal(result.result.blocksCreated, 1);
  assert.equal(result.result.errors.length, 0);

  const block = result.state.blocks[0]!;
  const covered = blockCoveredIds(messages, block);
  assert.ok(
    !covered.has("catalog"),
    "catalog must be excluded from the block's coverage (stays visible)",
  );
  assert.ok(covered.has("a"), "regular msg 'a' folded");
  assert.ok(covered.has("d"), "regular msg 'd' folded");
  assert.equal(block.startSeq, 2, "coverage interval starts at 'a'");
  assert.equal(block.endSeq, 3, "coverage interval ends at 'd'");
  assert.equal(
    block.summary,
    validSummary,
    "summary is exactly what the author wrote — no protected content appended",
  );
});

test("isMessageProtected: applies to every content type, not just user text", () => {
  const core = createCore();
  // #9062 layout: protected message at the head keeps the folded set
  // {a, d} contiguous (interval [2,3]).
  const messages = [
    msg("assistant-catalog", catalogText, "assistant"),
    msg("a", longText),
    msg("d", longText),
  ];
  const state = setupRefs(messages);
  const config = cfg({ isMessageProtected: catalogGuard });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00003", summary: validSummary }],
    messages,
    state,
    config,
  });

  const block = result.state.blocks[0]!;
  const covered = blockCoveredIds(messages, block);
  assert.ok(
    !covered.has("assistant-catalog"),
    "assistant-role message matching the predicate is protected too",
  );
  assert.ok(covered.has("a"), "msg 'a' folded");
  assert.ok(covered.has("d"), "msg 'd' folded");
});

test("isMessageProtected: without the predicate the same message folds normally", () => {
  const core = createCore();
  const messages = [
    msg("a", longText),
    msg("catalog", catalogText),
    msg("d", longText),
  ];
  const state = setupRefs(messages);
  const config = cfg(); // no isMessageProtected

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00003", summary: validSummary }],
    messages,
    state,
    config,
  });

  const block = result.state.blocks[0]!;
  assert.ok(
    blockCoveredIds(messages, block).has("catalog"),
    "unset predicate = byte-identical behavior: catalog folds like any other message",
  );
  assert.equal(block.startSeq, 1, "all three messages folded: interval starts at 1");
  assert.equal(block.endSeq, 3, "all three messages folded: interval ends at 3");
});

test("isMessageProtected: predicate-protected message gets a BLOCKED ref via processTurn (never advertised)", () => {
  const core = createCore();
  const messages = [
    msg("a", longText),
    msg("catalog", catalogText),
    msg("d", longText),
  ];
  const state = createInitialState();
  const config = cfg({ isMessageProtected: catalogGuard });

  const turn = core.processTurn({
    messages,
    state,
    config,
    tokenCount: 1000,
  });

  assert.equal(
    turn.state.messageRefs.byRaw["catalog"],
    BLOCKED_REF,
    "protected message must carry the BLOCKED ref (no mNNNNN allocated)",
  );
  assert.notEqual(
    turn.state.messageRefs.byRaw["a"],
    BLOCKED_REF,
    "unprotected message keeps a normal ref",
  );
  assert.notEqual(
    turn.state.messageRefs.byRaw["d"],
    BLOCKED_REF,
    "unprotected message keeps a normal ref",
  );
});

test("isMessageProtected: legacy refs assigned before protection still cannot be folded (upgrade path)", () => {
  const core = createCore();
  // #9062 layout: protected message at the head keeps the folded set
  // {a, d} contiguous (interval [2,3]).
  const messages = [
    msg("catalog", catalogText),
    msg("a", longText),
    msg("d", longText),
  ];
  // Simulates a session whose state predates the guard: refs were assigned
  // with NO protection, so the catalog holds a live m-ref.
  const state = setupRefs(messages);
  assert.notEqual(state.messageRefs.byRaw["catalog"], BLOCKED_REF);
  const config = cfg({ isMessageProtected: catalogGuard });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00003", summary: validSummary }],
    messages,
    state,
    config,
  });

  const block = result.state.blocks[0]!;
  const covered = blockCoveredIds(messages, block);
  assert.ok(
    !covered.has("catalog"),
    "pre-existing ref does not make the message foldable once protected",
  );
  assert.ok(covered.has("a"), "msg 'a' folded");
  assert.ok(covered.has("d"), "msg 'd' folded");
});

test("isMessageProtected: range consisting solely of protected messages is a clean no-op", () => {
  const core = createCore();
  const messages = [msg("catalog", catalogText)];
  const state = setupRefs(messages);
  const config = cfg({ isMessageProtected: catalogGuard });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00001", summary: validSummary }],
    messages,
    state,
    config,
  });

  assert.equal(result.result.blocksCreated, 0, "nothing may be created");
  // #4521: entirely-protected range is the idempotent no-op class — loud
  // enough (warning names the cause) without poisoning a mixed batch or
  // feeding the retry loops a FAILED receipt for a legal request.
  assert.equal(result.result.errors.length, 0);
  assert.equal(result.result.noop, true);
  assert.match(
    result.result.warnings.join(" "),
    /protected or filtered/,
    "the warning must say everything in the range is protected",
  );
});
