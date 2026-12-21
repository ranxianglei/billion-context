import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import {
  blockCoveredIds,
  coveredMessageIds,
  createInitialState,
} from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { defaultConfig } from "../src/config.js";
import type { Config, CoreMessage } from "../src/types.js";

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text };
}

function toolCall(
  id: string,
  toolName: string,
  callId: string,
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

function setupRefs(messages: CoreMessage[]) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  return state;
}

// #9062: production hosts stamp every message with ledgerSeq (rid), so folds
// record exact rid intervals. Fixtures are stamped by 1-based position;
// protected tool pairs are placed AFTER the regular messages so the foldable
// set stays contiguous — a hole in the middle would leave the interval
// unprovable and the block covering nothing.
function stamped(messages: CoreMessage[]): CoreMessage[] {
  return messages.map((m, i) => ({ ...m, ledgerSeq: i + 1 }));
}

const longText = "x".repeat(6000);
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

test("Feature 2: protected tool-call is excluded from compression range", () => {
  const core = createCore();
  // #9062: regular messages first, protected pair last — the foldable set
  // (a, d) stays contiguous so the rid interval [1, 2] is provable.
  const messages = stamped([
    msg("a", longText),
    msg("d", longText),
    toolCall("b", "skill", "call1", '{"name":"git-master"}'),
    toolResult("c", "call1", "skill output"),
  ]);
  const state = setupRefs(messages);
  const config = cfg({ protectedTools: ["skill"] });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: validSummary }],
    messages,
    state,
    config,
  });

  assert.equal(result.result.blocksCreated, 1);
  assert.equal(result.result.errors.length, 0);

  const block = result.state.blocks[0]!;
  // #9062: the block records the rid interval of its foldable set — the
  // regular pair (a, d — seqs 1-2) is contiguous, so the interval is
  // provable; the protected pair (b, c — seqs 3-4) falls outside it.
  const covered = blockCoveredIds(messages, block);
  assert.ok(!covered.has("b"), "tool-call 'b' should be excluded");
  assert.ok(!covered.has("c"), "tool-result 'c' should be excluded");
  assert.ok(covered.has("a"), "regular msg 'a' should remain");
  assert.ok(covered.has("d"), "regular msg 'd' should remain");
  // Bug 39 regression: the state-level coverage union must also exclude
  // protected tool messages, otherwise the block would mark them as covered
  // and hide them.
  const stateCovered = coveredMessageIds(result.state, messages);
  assert.ok(
    !stateCovered.has("b"),
    "tool-call 'b' excluded from effective coverage",
  );
  assert.ok(
    !stateCovered.has("c"),
    "tool-result 'c' excluded from effective coverage",
  );
  assert.ok(
    stateCovered.has("a"),
    "regular msg 'a' in effective coverage",
  );
  assert.ok(
    stateCovered.has("d"),
    "regular msg 'd' in effective coverage",
  );
});

test("Feature 2: protected tool messages are filtered out, not appended", () => {
  const core = createCore();
  // #9062: regular messages first, protected pair last — the foldable set
  // (a, d) stays contiguous so the rid interval [1, 2] is provable.
  const messages = stamped([
    msg("a", longText),
    msg("d", longText),
    toolCall("b", "skill", "call1", '{"name":"git-master"}'),
    toolResult("c", "call1", "skill output"),
  ]);
  const state = setupRefs(messages);
  const config = cfg({ protectedTools: ["skill"] });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: validSummary }],
    messages,
    state,
    config,
  });

  const block = result.state.blocks[0]!;
  // #9062: interval semantics as above — the protected pair falls outside
  // the recorded interval and out of the state-level union.
  const covered = blockCoveredIds(messages, block);
  assert.ok(
    !covered.has("b"),
    "protected skill tool-call excluded from compressed set",
  );
  assert.ok(
    !covered.has("c"),
    "protected skill tool-result excluded",
  );
  // Bug 39 regression: the state-level coverage union matches the block's
  // interval here (no consumed blocks), so protected messages are excluded
  // from both.
  const stateCovered = coveredMessageIds(result.state, messages);
  assert.ok(
    !stateCovered.has("b"),
    "protected skill tool-call excluded from effective coverage",
  );
  assert.ok(
    !stateCovered.has("c"),
    "protected skill tool-result excluded from effective coverage",
  );
  assert.ok(
    !block.summary.includes("Protected:"),
    "no protected content folded into summary",
  );
  assert.ok(
    !block.summary.includes('{"name":"git-master"}'),
    "protected tool content not leaked into summary",
  );
  assert.equal(
    block.summary,
    validSummary,
    "summary is exactly what the author wrote",
  );
});

test("Feature 2: non-protected tool-call is NOT excluded", () => {
  const core = createCore();
  // #9062: stamped by 1-based position; nothing protected — the whole span
  // folds and the interval [1, 4] is provable.
  const messages = stamped([
    msg("a", longText),
    toolCall("b", "bash", "call1", '{"command":"ls"}'),
    toolResult("c", "call1", "file1\nfile2"),
    msg("d", longText),
  ]);
  const state = setupRefs(messages);
  const config = cfg({ protectedTools: ["skill"] });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: validSummary }],
    messages,
    state,
    config,
  });

  const block = result.state.blocks[0]!;
  // #9062: nothing protected — the whole span folds and the interval [1, 4]
  // covers every message.
  const covered = blockCoveredIds(messages, block);
  assert.ok(
    covered.has("b"),
    "non-protected bash tool-call should be compressed",
  );
  assert.ok(
    covered.has("c"),
    "non-protected bash tool-result should be compressed",
  );
  assert.ok(
    !block.summary.includes("Protected:"),
    "no protected content appended for non-protected tools",
  );
});

test("Feature 2: compress tool itself is always protected", () => {
  const core = createCore();
  // #9062: regular messages first, protected pair last.
  const messages = stamped([
    msg("a", longText),
    msg("d", longText),
    toolCall(
      "b",
      "compress",
      "call1",
      '{"content":[{"startId":"m00001","endId":"m00001","summary":"test"}]}',
    ),
    toolResult("c", "call1", "compressed"),
  ]);
  const state = setupRefs(messages);
  const config = cfg({ protectedTools: ["compress"] });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: validSummary }],
    messages,
    state,
    config,
  });

  const block = result.state.blocks[0]!;
  // #9062: interval semantics — the protected pair falls outside the
  // recorded interval.
  const covered = blockCoveredIds(messages, block);
  assert.ok(!covered.has("b"), "compress tool-call should be excluded");
  assert.ok(!covered.has("c"), "compress tool-result should be excluded");
});

test("Feature 3: isToolProtected custom predicate excludes matching tools", () => {
  const core = createCore();
  // #9062: regular messages first, protected pair last.
  const messages = stamped([
    msg("a", longText),
    msg("d", longText),
    toolCall("b", "write", "call1", '{"path":"/secret/.env"}'),
    toolResult("c", "call1", "written"),
  ]);
  const state = setupRefs(messages);
  const config = cfg({
    protectedTools: [],
    isToolProtected: (toolName, toolInputText) => {
      if (toolName === "write" && toolInputText?.includes(".env")) return true;
      return false;
    },
  });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: validSummary }],
    messages,
    state,
    config,
  });

  const block = result.state.blocks[0]!;
  // #9062: interval semantics — the protected pair falls outside the
  // recorded interval.
  const covered = blockCoveredIds(messages, block);
  assert.ok(
    !covered.has("b"),
    "write to .env should be excluded by predicate",
  );
  assert.ok(
    !covered.has("c"),
    "write result should be excluded too",
  );
  assert.ok(
    !block.summary.includes("Protected:"),
    "no protected content folded into summary",
  );
});

test("Feature 3: wildcard pattern in protectedTools works", () => {
  const core = createCore();
  // #9062: regular messages first, protected pair last.
  const messages = stamped([
    msg("a", longText),
    msg("d", longText),
    toolCall("b", "skill-git-master", "call1", "{}"),
    toolResult("c", "call1", "done"),
  ]);
  const state = setupRefs(messages);
  const config = cfg({ protectedTools: ["skill-*"] });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: validSummary }],
    messages,
    state,
    config,
  });

  const block = result.state.blocks[0]!;
  // #9062: interval semantics — the protected message falls outside the
  // recorded interval.
  const covered = blockCoveredIds(messages, block);
  assert.ok(
    !covered.has("b"),
    "skill-* pattern should match skill-git-master",
  );
});

test("Feature 3: predicate returning false does not protect", () => {
  const core = createCore();
  // #9062: stamped by 1-based position; nothing protected — the whole span
  // folds and the interval [1, 4] is provable.
  const messages = stamped([
    msg("a", longText),
    toolCall("b", "bash", "call1", '{"command":"ls"}'),
    toolResult("c", "call1", "output"),
    msg("d", longText),
  ]);
  const state = setupRefs(messages);
  const config = cfg({
    protectedTools: [],
    isToolProtected: () => false,
  });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: validSummary }],
    messages,
    state,
    config,
  });

  const block = result.state.blocks[0]!;
  // #9062: nothing protected — the whole span folds and is covered.
  const covered = blockCoveredIds(messages, block);
  assert.ok(
    covered.has("b"),
    "predicate=false should not protect",
  );
});

test("Feature 2+3: both protectedTools and isToolProtected work together", () => {
  const core = createCore();
  // #9062: regular messages first, both protected pairs last — the foldable
  // set (a, f) stays contiguous so the rid interval [1, 2] is provable.
  const messages = stamped([
    msg("a", longText),
    msg("f", longText),
    toolCall("b", "skill", "call1", "{}"),
    toolResult("c", "call1", "skill out"),
    toolCall("d", "edit", "call2", '{"path":"secrets/key.pem"}'),
    toolResult("e", "call2", "edited"),
  ]);
  const state = setupRefs(messages);
  const config = cfg({
    protectedTools: ["skill"],
    isToolProtected: (name, input) =>
      name === "edit" && !!input?.includes(".pem"),
  });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00006", summary: validSummary }],
    messages,
    state,
    config,
  });

  const block = result.state.blocks[0]!;
  // #9062: the interval [1, 2] covers the regular pair (a, f); all four
  // protected messages (seqs 3-6) fall outside it.
  const covered = blockCoveredIds(messages, block);
  assert.ok(!covered.has("b"), "skill excluded by protectedTools");
  assert.ok(!covered.has("c"), "skill result excluded");
  assert.ok(!covered.has("d"), "edit excluded by predicate");
  assert.ok(!covered.has("e"), "edit result excluded");
  assert.ok(covered.has("a"), "regular msg remains");
  assert.ok(covered.has("f"), "regular msg remains");
  assert.ok(
    !block.summary.includes("Protected: skill"),
    "skill content NOT folded into summary",
  );
  assert.ok(
    !block.summary.includes("Protected: edit"),
    "edit content NOT folded into summary",
  );
});

test("compress tool is ALWAYS protected, even with empty protectedTools", () => {
  const core = createCore();
  // #9062: regular messages first, protected pair last.
  const messages = stamped([
    msg("a", longText),
    msg("d", longText),
    toolCall(
      "b",
      "compress",
      "call1",
      JSON.stringify({
        content: [
          { startId: "m00001", endId: "m00001", summary: "x".repeat(60) },
        ],
      }),
    ),
    toolResult("c", "call1", "compressed"),
  ]);
  const state = setupRefs(messages);
  // No protectedTools configured at all — compress must still be protected.
  const config = cfg({ protectedTools: [] });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: validSummary }],
    messages,
    state,
    config,
  });

  const block = result.state.blocks[0]!;
  // #9062: interval semantics — the protected pair falls outside the
  // recorded interval.
  const covered = blockCoveredIds(messages, block);
  assert.ok(
    !covered.has("b"),
    "compress tool-call excluded regardless of config",
  );
  assert.ok(
    !covered.has("c"),
    "compress tool-result excluded regardless of config",
  );
  assert.ok(covered.has("a"), "regular msg remains");
  assert.ok(covered.has("d"), "regular msg remains");
});

test("compress tool-result is protected by toolCallId pairing even without toolName", () => {
  // Hosts often project a tool-result with only toolCallId (no toolName).
  // The result half of a compress call must still be protected via pairing.
  const core = createCore();
  // #9062: regular messages first, protected pair last.
  const messages = stamped([
    msg("a", longText),
    msg("d", longText),
    toolCall("b", "compress", "callX", "{}"),
    {
      id: "c",
      role: "tool",
      contentType: "tool-result",
      toolCallId: "callX",
      text: "result".repeat(50),
    },
  ]);
  const state = setupRefs(messages);
  const config = cfg({ protectedTools: [] });

  const result = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: validSummary }],
    messages,
    state,
    config,
  });

  const block = result.state.blocks[0]!;
  // #9062: interval semantics — the protected pair falls outside the
  // recorded interval.
  const covered = blockCoveredIds(messages, block);
  assert.ok(
    !covered.has("b"),
    "compress tool-call excluded",
  );
  assert.ok(
    !covered.has("c"),
    "compress tool-result (no toolName) excluded via pairing",
  );
  assert.ok(covered.has("a"), "regular msg remains");
  assert.ok(covered.has("d"), "regular msg remains");
});
