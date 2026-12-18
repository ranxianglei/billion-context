// #8873: a successful partial fold cleared the whole emergency-truncate
// latch, so a clipped tool result OUTSIDE the fold range returned in full
// on the next below-threshold pass — an input spike right after compression,
// repeating after every disjoint fold. Only clips the fold covers retire;
// removed or edited messages retire theirs on the next pass, and a new
// message below the threshold is never clipped by someone else's entry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore, defaultConfig } from "../src/index.js";
import { createInitialState } from "../src/state.js";
import type { CompressionState, CoreMessage } from "../src/types.js";

const config = defaultConfig(100_000);
const core = createCore({
  countTokens: (s: string) => Math.ceil(s.length / 4),
});

function history(): CoreMessage[] {
  return [
    {
      id: "big",
      role: "tool",
      contentType: "tool-result",
      text: "X".repeat(50_000),
    },
    ...Array.from({ length: 50 }, (_, i): CoreMessage => ({
      id: "m" + i,
      role: i % 2 ? "assistant" : "user",
      contentType: "text",
      text: "msg " + i + " " + "a".repeat(2200),
    })),
  ];
}

function run(
  state: CompressionState,
  tokenCount: number,
  messages = history(),
) {
  return core.processTurn({
    messages,
    state,
    config,
    tokenCount,
    renderTags: "none",
  });
}

function fold(pass: ReturnType<typeof run>, from: string, to: string) {
  const ref = pass.state.messageRefs.byRaw;
  return core.applyCompression({
    state: pass.state,
    messages: pass.messages,
    config,
    ranges: [
      {
        startRef: ref[from]!,
        endRef: ref[to]!,
        topic: "test",
        summary:
          "A synthetic summary covering only the unrelated messages in this range.",
      },
    ],
  });
}

const bigText = (pass: ReturnType<typeof run>) =>
  pass.messages.find((m) => m.id === "big")!.text!;

test("#8873: disjoint folds keep an unrelated clip latched, repeatedly", () => {
  const first = run(createInitialState(), 96_000);
  const clipped = bigText(first);
  assert.ok(clipped.length < 50_000, "first pass clips the oversized result");
  assert.equal(
    bigText(run(first.state, 60_000)),
    clipped,
    "control: no fold, clip holds",
  );

  const a = fold(first, "m2", "m21");
  assert.equal(a.result.blocksCreated, 1);
  const post = run(a.state, 60_000);
  assert.equal(
    bigText(post),
    clipped,
    "first disjoint fold does not restore the full text",
  );

  const high = run(post.state, 96_000);
  assert.equal(bigText(high), clipped);
  const b = fold(high, "m22", "m31");
  assert.equal(b.result.blocksCreated, 1);
  const post2 = run(b.state, 60_000);
  assert.equal(
    bigText(post2),
    clipped,
    "second disjoint fold does not restore it either",
  );
  assert.equal(post2.state.blocks.filter((blk) => blk.active).length, 2);

  const withNew = run(b.state, 60_000, [
    ...history(),
    {
      id: "big2",
      role: "tool",
      contentType: "tool-result",
      text: "Z".repeat(50_000),
    },
  ]);
  assert.equal(
    withNew.messages.find((m) => m.id === "big2")!.text!.length,
    50_000,
    "a newly arriving message below the threshold stays unclipped",
  );
  assert.equal(bigText(withNew), clipped);
});

test("#8873: a fold covering the clipped message retires its clip", () => {
  const first = run(createInitialState(), 96_000);
  assert.ok(first.state.emergencyTruncateLatch?.length, "clip latched");
  const covered = fold(first, "big", "m21");
  assert.equal(covered.result.blocksCreated, 1);
  assert.equal(
    covered.state.emergencyTruncateLatch,
    undefined,
    "covered clip retires at fold time, before any later pass",
  );
});

test("#8873: a removed message retires its clip on the next pass", () => {
  const first = run(createInitialState(), 96_000);
  const a = fold(first, "m2", "m21");
  const withoutBig = run(
    a.state,
    60_000,
    history().filter((m) => m.id !== "big"),
  );
  assert.equal(withoutBig.state.emergencyTruncateLatch, undefined);
  assert.equal(
    bigText(run(withoutBig.state, 60_000)).length,
    50_000,
    "the retired clip is not replayed when the message returns",
  );
});

test("#8873: an edited message behind the same id never inherits the stale clip", () => {
  const first = run(createInitialState(), 96_000);
  const a = fold(first, "m2", "m21");
  const edited = history();
  edited[0] = { ...edited[0]!, text: "Y".repeat(50_000) };
  const post = run(a.state, 60_000, edited);
  assert.equal(
    bigText(post),
    "Y".repeat(50_000),
    "edited text forwards as itself",
  );
  assert.equal(
    post.state.emergencyTruncateLatch,
    undefined,
    "stale entry retired",
  );
});
