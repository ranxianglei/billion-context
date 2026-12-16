// #3939 latch replay guard: a latch entry is keyed by ref, and refs follow the
// host message id. A host that keeps an id while the text behind it changes
// keeps the ref too, so the replay must check the entry was cut from THIS text
// before substituting it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore, defaultConfig } from "../src/index.js";
import { createInitialState } from "../src/state.js";
import type { CoreMessage } from "../src/types.js";

const WINDOW = 100_000;
const filler = (t: string) => `filler ${t} ` + "x".repeat(800);
const tiny = (t: string): CoreMessage[] => [
  { id: `raw-${t}`, role: "user", contentType: "text", text: "hi " + t + " " + filler(t) },
  { id: `raw-${t}-a`, role: "assistant", contentType: "text", text: "ok " + t },
];
const hist = (big: string): CoreMessage[] => [
  ...tiny("warm"),
  { id: "raw-big", role: "user", contentType: "text", text: big },
  ...tiny("tail1"),
  ...tiny("tail2"),
  ...tiny("tail3"),
  ...tiny("tail4"),
];

const FIRST = "alpha-beta ".repeat(4000);
const SECOND = "gamma-delta ".repeat(4000);

test("a latched clip is not replayed onto different text behind the same id", () => {
  const core = createCore(defaultConfig(WINDOW));
  const t1 = core.processTurn({ messages: hist(FIRST), state: createInitialState(), config: defaultConfig(WINDOW), tokenCount: 96_000, renderTags: "none" });
  const clipped = t1.messages.find((m) => m.id === "raw-big")!.text!;
  assert.ok(t1.state.emergencyTruncateLatch?.some((e) => e.text === clipped), "turn 1 latches the clip");

  const t2 = core.processTurn({ messages: hist(SECOND), state: t1.state, config: defaultConfig(WINDOW), tokenCount: 60_000, renderTags: "none" });
  assert.equal(t2.messages.find((m) => m.id === "raw-big")!.text, SECOND, "the new text is forwarded, not the clip of the old one");
});

test("the latch still replays its clip onto the text it was cut from", () => {
  const core = createCore(defaultConfig(WINDOW));
  const t1 = core.processTurn({ messages: hist(FIRST), state: createInitialState(), config: defaultConfig(WINDOW), tokenCount: 96_000, renderTags: "none" });
  const clipped = t1.messages.find((m) => m.id === "raw-big")!.text!;
  const t2 = core.processTurn({ messages: hist(FIRST), state: t1.state, config: defaultConfig(WINDOW), tokenCount: 60_000, renderTags: "none" });
  assert.equal(t2.messages.find((m) => m.id === "raw-big")!.text, clipped);
});
