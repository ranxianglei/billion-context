// #7791 moved the screen-drop budget from a module global to a
// WeakMap keyed by the warn sink, so two cores injecting distinct sinks no
// longer silence each other. The DEFAULT sink stayed a module-level singleton,
// though: createCore() fell back to it, so every core created without a
// Ports.warn port shared one key — the exact bug the change set out to fix,
// still live on the default path.
//
// Pinned here, both directions (#3617 gate discipline):
//   1. the factory: createDefaultWarnSink() yields a fresh sink per call, so
//      each default core owns its own budget (isolation at the warnScreenDrop
//      level AND end-to-end through two createCore() instances);
//   2. the legacy leg: the module-level consoleWarnSink stays a shared key on
//      purpose (direct screenRecommendedUnits callers that pass no sink keep
//      the historical process-wide budget) — documented, not an oversight.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCore,
  defaultConfig,
  createInitialState,
  defaultCountTokens,
} from "../src/index.js";
import {
  createDefaultWarnSink,
  consoleWarnSink,
  warnScreenDrop,
} from "../src/recommend.js";
import type { CoreMessage } from "../src/types.js";

const cjk = (n: number): string => "问".repeat(n);

function mk(parts: [string, CoreMessage["role"], number][]): CoreMessage[] {
  return parts.map(([id, role, len]) => ({ id, role, contentType: "text", text: cjk(len) }));
}

function count(messages: CoreMessage[]): number {
  return defaultCountTokens(messages.map((m) => m.text ?? "").join(""));
}

// The #7791 funnel-zero shape: islands clear the merge gate on the applyView
// but every projection endpoint dies on it → units advertised then zeroed →
// exactly one budgeted diagnostic per processTurn (see issue7791-warn-sink).
const LONG = mk([
  ["u0", "user", 3000], ["a1", "assistant", 3000],
  ["u2", "user", 3000], ["a3", "assistant", 3000],
  ["u4", "user", 3000], ["a5", "assistant", 3000],
  ["u6", "user", 3000], ["a7", "assistant", 3000],
]);
const LONG_HEAD = LONG.slice(0, 4);

test("two default sinks have independent screen-drop budgets", () => {
  const sinkA = createDefaultWarnSink();
  const sinkB = createDefaultWarnSink();
  const logged: string[] = [];
  const real = console.warn;
  console.warn = (m: string) => logged.push(String(m));
  try {
    for (let i = 0; i < 45; i++) warnScreenDrop(sinkA, `a${i}`);
    const afterA = logged.length;
    for (let i = 0; i < 3; i++) warnScreenDrop(sinkB, `b${i}`);
    assert.equal(afterA, 40, "core A logs its budget verbatim");
    assert.equal(
      logged.length - afterA,
      3,
      "core B's first drops must NOT be silenced by core A's spent budget",
    );
  } finally {
    console.warn = real;
  }
});

test("the module-level consoleWarnSink stays a shared key (legacy leg)", () => {
  const logged: string[] = [];
  const real = console.warn;
  console.warn = (m: string) => logged.push(String(m));
  try {
    for (let i = 0; i < 45; i++) warnScreenDrop(consoleWarnSink, `shared${i}`);
    const afterFirst = logged.length;
    for (let i = 0; i < 3; i++) warnScreenDrop(consoleWarnSink, `shared-late${i}`);
    assert.equal(afterFirst, 40);
    assert.equal(logged.length - afterFirst, 0, "the singleton keeps the historical shared budget");
  } finally {
    console.warn = real;
  }
});

test("createDefaultWarnSink returns a fresh sink on every call", () => {
  assert.notEqual(createDefaultWarnSink(), createDefaultWarnSink());
  assert.notEqual(createDefaultWarnSink(), consoleWarnSink);
});

// The regression #8016 fixes, pinned end-to-end: createCore() used to fall
// back to the shared consoleWarnSink, so every default core in a process
// shared one budget. Two cores with NO warn port must each log their own
// first 40 drops. This is the wiring the factory-freshness test alone cannot
// see — reverting createCore to the shared singleton leaves the factory tests
// green while the bug returns.
test("#8016: two default cores (no Ports.warn) isolate their screen-drop budgets", () => {
  const coreA = createCore();
  const coreB = createCore();
  const logged: string[] = [];
  const real = console.warn;
  console.warn = (m: string) => logged.push(String(m));
  try {
    // Spend core A's 40-drop budget: 45 funnel-zero turns → 40 logged, 5 silenced.
    for (let i = 0; i < 45; i++) {
      coreA.processTurn({
        messages: LONG,
        state: createInitialState(),
        config: defaultConfig(200_000),
        tokenCount: count(LONG),
        renderTags: "none",
        applyView: LONG_HEAD,
      });
    }
    const afterA = logged.length;
    // Core B must still log its first 3 (not starved by A's spent budget).
    for (let i = 0; i < 3; i++) {
      coreB.processTurn({
        messages: LONG,
        state: createInitialState(),
        config: defaultConfig(200_000),
        tokenCount: count(LONG),
        renderTags: "none",
        applyView: LONG_HEAD,
      });
    }
    assert.equal(afterA, 40, "core A logs its 40-drop budget verbatim");
    assert.equal(
      logged.length - afterA,
      3,
      "core B's first drops are NOT silenced by core A's spent budget",
    );
  } finally {
    console.warn = real;
  }
});
