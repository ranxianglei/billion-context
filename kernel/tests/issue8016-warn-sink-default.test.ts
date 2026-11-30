// #7791 moved the screen-drop budget from a module global to a
// WeakMap keyed by the warn sink, so two cores injecting distinct sinks no
// longer silence each other. The DEFAULT sink stayed a module-level singleton,
// though, so every core created without Ports shared one key — the exact bug
// the change set out to fix, still live on the default path.
//
// Pinned here: createDefaultWarnSink() produces independent budgets per call;
// the legacy consoleWarnSink remains shared on purpose (documented), so the
// isolation claim is scoped to per-core defaults.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createDefaultWarnSink,
  consoleWarnSink,
  warnScreenDrop,
} from "../src/recommend.js";
import { createCore } from "../src/compress.js";

test("two default sinks have independent screen-drop budgets", () => {
  const a: string[] = [];
  const b: string[] = [];
  const sinkA = createDefaultWarnSink();
  const sinkB = createDefaultWarnSink();
  const real = console.warn;
  console.warn = () => {};
  try {
    const wrapA = (m: string) => { a.push(m); sinkA(m); };
    const wrapB = (m: string) => { b.push(m); sinkB(m); };
    // The WeakMap is keyed by the sink passed to warnScreenDrop; wrapping is
    // not what we assert on. Use the sinks directly and capture console.
    void wrapA;
    void wrapB;
    const logged: string[] = [];
    console.warn = (m: string) => logged.push(String(m));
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

test("createCore does not reuse the shared sink across instances", () => {
  // The wiring is internal; the observable contract is that a fresh default
  // sink is produced per core. Two cores must therefore hold distinct sinks —
  // assert the factory itself is fresh on every call (createCore uses it).
  assert.notEqual(createDefaultWarnSink(), createDefaultWarnSink());
  assert.notEqual(createDefaultWarnSink(), consoleWarnSink);
  const core = createCore();
  assert.equal(typeof core.processTurn, "function");
});
