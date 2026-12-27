// #9497 turn-granular fold plan — turnAwareFoldPlan unit tests.
//
// turnAligned recommendation policy: a turn whose foldable mass already clears
// minCompressRange is recommended whole (recent-tail protection carves the
// partial fold at apply time); several small turns that individually miss the
// threshold but clear it in aggregate are recommended TOGETHER as separate
// per-turn ranges, so ONE compress call carries them and the per-call #847
// char sum clears the gate. Turn anchors (turn-start user messages) stay hard
// gaps, so the plan never merges across turns (no #3953 interaction). Legacy
// mergeRangesToThreshold is untouched when turnAligned is off.
import test from "node:test";
import assert from "node:assert/strict";
import { defaultConfig } from "../kernel/src/config.js";
import {
  buildCompressibleRanges,
  computeProtectedRefs,
  mergeRangesToThreshold,
  turnAwareFoldPlan,
} from "../kernel/src/recommend.js";
import { createInitialState } from "../kernel/src/state.js";
import { assignRefs } from "../kernel/src/refs.js";
import type { CompressibleRange, CoreMessage } from "../kernel/src/types.js";

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
  extra: Partial<CoreMessage> = {},
): CoreMessage {
  return { id, role, contentType: "text", text, ...extra };
}
const toolCall = (id: string, callId: string): CoreMessage =>
  msg(id, "{}", "assistant", { contentType: "tool-call", toolCallId: callId, toolName: "bash" });
const toolResult = (id: string, callId: string, text: string): CoreMessage =>
  msg(id, text, "tool", { contentType: "tool-result", toolCallId: callId });

function plan(messages: CoreMessage[], minChars: number) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  const config = defaultConfig(200000, {
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    compress: { minCompressRange: minChars, maxSummaryLength: 20000, minSummaryLength: 50 },
    turnAligned: true,
  });
  const prot = computeProtectedRefs(messages, state, config);
  const ranges = buildCompressibleRanges(messages, state, config, prot);
  const out: {
    turn: CompressibleRange[];
    legacy: CompressibleRange[];
    segments: CompressibleRange[];
  } = {
    turn: turnAwareFoldPlan(ranges.compressible, minChars),
    legacy: mergeRangesToThreshold(ranges.compressible, minChars),
    segments: ranges.compressible,
  };
  return out;
}

// work mass: n tool pairs whose results are sz chars (unique ids per turn t).
// One pair renders to a (2 + sz + 2)-char segment: tool-call "{}" + result + a
// trailing assistant "ok"/"done".
function work(t: number, n: number, sz: number): CoreMessage[] {
  const out: CoreMessage[] = [];
  const txt = "y".repeat(sz);
  for (let i = 0; i < n; i++) {
    const k = t * 100 + i;
    out.push(toolCall("c" + k, "call_" + k));
    out.push(toolResult("r" + k, "call_" + k, txt));
  }
  return out;
}

test("#9497: three small turns batch together where legacy emits none", () => {
  const msgs = [
    msg("u1", "task one"), ...work(1, 1, 140), msg("a1", "ok", "assistant"),
    msg("u2", "task two"), ...work(2, 1, 140), msg("a2", "ok", "assistant"),
    msg("u3", "task three"), ...work(3, 1, 140), msg("a3", "ok", "assistant"),
  ];
  const { turn, legacy, segments } = plan(msgs, 300);
  assert.equal(segments.length, 3, "three per-turn segments");
  assert.equal(legacy.length, 0, "legacy merger drops all three (each ~144 < 300)");
  assert.equal(turn.length, 3, "turn plan batches all three small turns (432 >= 300)");
  const turnSpans = turn.map((r) => r.startRef + ".." + r.endRef).sort();
  const segSpans = segments.map((r) => r.startRef + ".." + r.endRef).sort();
  assert.deepEqual(turnSpans, segSpans, "each emitted range is exactly one turn segment");
});

test("#9497: small turns below the aggregate threshold are dropped", () => {
  const msgs = [
    msg("u1", "t1"), ...work(1, 1, 45), msg("a1", "ok", "assistant"),
    msg("u2", "t2"), ...work(2, 1, 45), msg("a2", "ok", "assistant"),
    msg("u3", "t3"), ...work(3, 1, 45), msg("a3", "ok", "assistant"),
  ];
  const { turn, legacy } = plan(msgs, 300);
  assert.equal(turn.length, 0, "aggregate ~147 < 300 -> nothing recommended");
  assert.equal(legacy.length, 0);
});

test("#9497: a lone small turn is dropped (no batch to clear the gate)", () => {
  const msgs = [msg("u1", "solo"), ...work(1, 1, 140), msg("a1", "ok", "assistant")];
  const { turn, legacy } = plan(msgs, 300);
  assert.equal(turn.length, 0);
  assert.equal(legacy.length, 0);
});

test("#9497: a big turn is recommended whole; small turns ride only if they clear", () => {
  const msgs = [
    msg("u1", "big"), ...work(1, 2, 300), msg("a1", "done", "assistant"),
    msg("u2", "s1"), ...work(2, 1, 140), msg("a2", "ok", "assistant"),
    msg("u3", "s2"), ...work(3, 1, 140), msg("a3", "ok", "assistant"),
  ];
  const { turn, legacy, segments } = plan(msgs, 300);
  assert.equal(turn.length, 1, "big turn (~608) whole; two small turns (288 < 300) dropped");
  assert.equal(turn[0].startRef, segments[0].startRef, "the emitted range is the big turn");
  assert.equal(legacy.length, 1);
});

test("#9497: never merges across a turn anchor — each clearing turn is its own range", () => {
  const msgs = [
    msg("u1", "one"), ...work(1, 1, 320), msg("a1", "ok", "assistant"),
    msg("u2", "two"), ...work(2, 1, 320), msg("a2", "ok", "assistant"),
  ];
  const { turn } = plan(msgs, 300);
  assert.equal(turn.length, 2, "each clearing turn (~324) is its own range");
  assert.ok(turn[0].endRef < turn[1].startRef, "ranges are disjoint + ordered (anchor between)");
});
