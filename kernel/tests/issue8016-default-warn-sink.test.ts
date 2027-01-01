// #8016: the default warn sink must be per-core, not a process singleton.
//
// #7791 moved the screen-drop warn budget from a module global to a WeakMap
// keyed by the sink OBJECT, so two cores that inject DISTINCT sinks no longer
// silence each other. But the default sink (createCore without a `warn` port)
// was still the module-level `consoleWarnSink` singleton — one object for the
// whole process — so every unwired core shared ONE budget: a busy core
// exhausted the 40 and silently dropped a sibling core's diagnostics (shadow
// core, parallel tests, multi-session host). The fix wires
// `createConsoleWarnSink()` — a FRESH sink per core — as the default. This pins
// both directions:
//   1. the per-core default-sink factory yields independent budgets (two cores
//      never starve each other);
//   2. the singleton `consoleWarnSink` keeps its historical shared budget
//      (direct callers of screenRecommendedUnits that pass no sink — the
//      documented legacy leg).
//
// #9316 note: this used to be driven end-to-end through two unwired
// `createCore()` instances running the scan/applyView mismatch shape (LONG +
// applyView head), which produced exactly one screen-drop per turn. #9316 made
// the recommend node build on the applyView, so that shape now has nothing
// compressible and emits no drops — the end-to-end driver is gone. What remains
// pinned here is the per-core budget MECHANISM: `createConsoleWarnSink()` hands
// back a fresh sink with its own WeakMap-keyed budget, so two cores never starve
// each other. The one-line wiring that relies on it — `createCore` defaulting to
// `ports.warn ?? createConsoleWarnSink()` (compress.ts:438) rather than the
// singleton — is no longer pinned end-to-end, because no simple processTurn
// shape drops post-#9316 to drive it; a regression to the singleton would need a
// content-rejection drop (projection.fatal / block-consumption / the #2663
// split) to manifest. The mismatch shape's post-#9316 silence is pinned in
// issue7791-warn-sink.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { consoleWarnSink, createConsoleWarnSink, warnScreenDrop } from "../src/recommend.js";

test("#8016: the per-core default-sink factory keeps independent budgets", () => {
  const lines: string[] = [];
  const real = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    // Exactly what two unwired cores each get: createCore wires
    // `ports.warn ?? createConsoleWarnSink()`, so each core's default sink is a
    // fresh object with its own WeakMap-keyed budget.
    const sinkA = createConsoleWarnSink();
    const sinkB = createConsoleWarnSink();
    for (let i = 0; i < 45; i++) warnScreenDrop(sinkA, `coreA unit m00001..m00002: ${i}`);
    const afterA = lines.length;
    for (let i = 0; i < 3; i++) warnScreenDrop(sinkB, `coreB unit m00001..m00002: ${i}`);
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
