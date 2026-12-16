// #8016: the default warn sink must be per-core, not a process singleton.
//
// #7791 moved the screen-drop warn budget from a module global to a WeakMap
// keyed by the sink OBJECT, so two cores that inject DISTINCT sinks no longer
// silence each other. But the default sink (createCore without a `warn` port)
// was still the module-level `consoleWarnSink` singleton — one object for the
// whole process — so every unwired core shared ONE budget: a busy core
// exhausted the 40 and silently dropped a sibling core's diagnostics (shadow
// core, parallel tests, multi-session host). This pins both directions:
//   1. two unwired cores each log their own first 40 (independent budgets);
//   2. the singleton `consoleWarnSink` keeps its historical shared budget
//      (direct callers of screenRecommendedUnits that pass no sink — the
//      documented legacy leg).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore, defaultConfig, createInitialState, defaultCountTokens } from "../src/index.js";
import { consoleWarnSink, warnScreenDrop } from "../src/recommend.js";
import type { CoreMessage } from "../src/types.js";

const cjk = (n: number): string => "问".repeat(n);

function mk(parts: [string, CoreMessage["role"], number][]): CoreMessage[] {
  return parts.map(([id, role, len]) => ({ id, role, contentType: "text", text: cjk(len) }));
}

function count(messages: CoreMessage[]): number {
  return defaultCountTokens(messages.map((m) => m.text ?? "").join(""));
}

// Same session shape as issue7791's "units clear the gate then die at the
// screen" case: 8 long messages, fold view = head only → exactly ONE
// funnel-zero drop per turn (pinned by issue7791-warn-sink.test.ts).
const LONG = mk([
  ["u0", "user", 3000], ["a1", "assistant", 3000],
  ["u2", "user", 3000], ["a3", "assistant", 3000],
  ["u4", "user", 3000], ["a5", "assistant", 3000],
  ["u6", "user", 3000], ["a7", "assistant", 3000],
]);
const LONG_HEAD = LONG.slice(0, 4);

/** Run `turns` funnel-zero turns on `core`; each produces exactly one drop. */
function runDrops(core: ReturnType<typeof createCore>, turns: number): void {
  for (let i = 0; i < turns; i++) {
    core.processTurn({
      messages: LONG,
      state: createInitialState(),
      config: defaultConfig(200_000),
      tokenCount: count(LONG),
      renderTags: "none",
      applyView: LONG_HEAD,
    });
  }
}

test("#8016: two unwired cores each keep their own screen-drop budget", () => {
  const lines: string[] = [];
  const real = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    const coreA = createCore(); // no warn port → default (fresh) sink
    const coreB = createCore(); // no warn port → default (fresh) sink, distinct from A's
    runDrops(coreA, 45); // A's sink: 45 drops → 40 logged, 5 suppressed
    const afterA = lines.length;
    runDrops(coreB, 3); // B's sink: 3 drops → all 3 logged (its own budget)
    assert.equal(afterA, 40, `core A should log its first 40, got ${afterA}`);
    assert.equal(
      lines.length - afterA,
      3,
      `core B should log all 3 of its own (own budget), got ${lines.length - afterA}`,
    );
  } finally {
    console.warn = real;
  }
});

test("#8016: the singleton consoleWarnSink keeps its historical shared budget", () => {
  const lines: string[] = [];
  const real = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    for (let i = 0; i < 45; i++) warnScreenDrop(consoleWarnSink, `coreA-${i}`);
    const afterA = lines.length;
    for (let i = 0; i < 3; i++) warnScreenDrop(consoleWarnSink, `coreB-${i}`);
    assert.equal(afterA, 40, "the singleton caps the first caller at 40");
    assert.equal(
      lines.length - afterA,
      0,
      "a second caller on the same singleton is starved (legacy shared budget, unchanged)",
    );
  } finally {
    console.warn = real;
  }
});
