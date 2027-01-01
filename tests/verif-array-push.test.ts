/**
 * #10071 — verif translator Array.prototype.push extra arguments.
 *
 * The push case read only args[0], so `a.push(2, 3)` folded length 2 while
 * real JS appends every argument (length 3), and returned the pushed value /
 * receiver instead of the new length. JS push appends all arguments in order
 * and returns the array's new length (ternary receivers included).
 *
 * Solver-free: translateFunction probes + constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-array-push.ts");

type Ctx = ReturnType<typeof newCtx>;
type NumTerm = { c?: number; toString(): string };

type ExecResult = {
  ret: SymVal;
  assumptions: unknown[];
  degradations: string[];
};

function execFn(fn: string, params: (ctx: Ctx) => Record<string, SymVal> = () => ({})): ExecResult {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.ok(r.ret, `${fn} returns a value`);
  return { ret: r.ret, assumptions: r.assumptions, degradations };
}

function probe(fn: string, params: (ctx: Ctx) => Record<string, SymVal> = () => ({})): SymVal {
  const r = execFn(fn, params);
  assert.deepEqual(r.degradations, [], `no degradations expected for ${fn} (got: ${r.degradations.join("; ")})`);
  return r.ret;
}

function assertNoFalseAssumption(r: ExecResult, label: string): void {
  const strings = r.assumptions.map((a) => String(a));
  assert.ok(!strings.includes("false"), `${label} must not emit a false boundary assumption (got: ${strings.join("; ")})`);
}

function constNum(v: SymVal, label: string): number {
  assert.equal(v.kind, "num", `${label} returns a number term`);
  const t = (v as { kind: "num"; t: NumTerm }).t;
  assert.equal(typeof t.c, "number", `${label} folds to a numeric constant (got ${String(t)})`);
  return t.c as number;
}

function arrParam(ctx: Ctx, elems: number[]): SymVal {
  return {
    kind: "arr",
    elems: elems.map((n) => ({ kind: "num", t: ctx.Real.val(n) })),
    len: ctx.Real.val(elems.length),
  };
}

test("verif #10071: push appends every argument", () => {
  assert.equal(constNum(probe("pushExtraLen"), "pushExtraLen"), 3);
  assert.equal(constNum(probe("pushExtraContents"), "pushExtraContents"), 123);
  assert.equal(constNum(probe("pushThreeArgsLen"), "pushThreeArgsLen"), 4);
  assert.equal(constNum(probe("pushThreeArgsContents"), "pushThreeArgsContents"), 234);
});

test("verif #10071: push returns the new array length", () => {
  assert.equal(constNum(probe("pushReturnsNewLength"), "pushReturnsNewLength"), 3);
});

test("verif #10071: ternary receiver appends all arguments and returns new length", () => {
  for (const flag of [true, false]) {
    const local = probe("ternaryPushLocal", (ctx) => ({ flag: { kind: "bool", t: ctx.Bool.val(flag) } }));
    assert.equal(constNum(local, `ternaryPushLocal(${flag})`), flag ? 302 : 104);
    const ret = probe("ternaryPushReturn", (ctx) => ({ flag: { kind: "bool", t: ctx.Bool.val(flag) } }));
    assert.equal(constNum(ret, `ternaryPushReturn(${flag})`), flag ? 3 : 4);
  }
});

test("verif #10071: array parameter push with extra arguments", () => {
  const len = probe("pushExtraSymbolicLen", (ctx) => ({ a: arrParam(ctx, [1]) }));
  assert.equal(constNum(len, "pushExtraSymbolicLen"), 3);
  const contents = probe("pushExtraSymbolicContents", (ctx) => ({ a: arrParam(ctx, [1]) }));
  assert.equal(constNum(contents, "pushExtraSymbolicContents"), 178);
});

test("verif #10071: single-argument push control unchanged", () => {
  assert.equal(constNum(probe("pushSingleArgControl"), "pushSingleArgControl"), 22);
});

test("verif #10071: bounded-slot overflow degrades explicitly instead of false assumptions", () => {
  const full = execFn("pushFullSlotLength");
  assert.equal(constNum(full.ret, "pushFullSlotLength"), 9);
  assert.ok(full.degradations.some((d) => d.includes("push beyond bounded array slots")), "full-slot push must degrade");
  assertNoFalseAssumption(full, "pushFullSlotLength");

  const over = execFn("pushOverflowSlots");
  assert.equal(constNum(over.ret, "pushOverflowSlots"), 908);
  assert.ok(over.degradations.some((d) => d.includes("push beyond bounded array slots")), "overflowing push must degrade");
  assertNoFalseAssumption(over, "pushOverflowSlots");
});

test("verif #10071: ternary full-slot receiver updates the selected array and degrades overflow", () => {
  const on = execFn("ternaryPushFullSlot", (ctx) => ({ flag: { kind: "bool", t: ctx.Bool.val(true) } }));
  assert.equal(constNum(on.ret, "ternaryPushFullSlot(true)"), 909);
  assert.ok(on.degradations.some((d) => d.includes("push beyond bounded array slots")), "overflowing ternary leaf must degrade");
  assertNoFalseAssumption(on, "ternaryPushFullSlot(true)");

  const off = execFn("ternaryPushFullSlot", (ctx) => ({ flag: { kind: "bool", t: ctx.Bool.val(false) } }));
  assert.equal(constNum(off.ret, "ternaryPushFullSlot(false)"), 802);
  assert.deepEqual(off.degradations, [], "in-bound ternary leaf must stay degradation-free");
  assertNoFalseAssumption(off, "ternaryPushFullSlot(false)");
});

test("verif #10071: ternary overflow degrades only on the overflowing arm", () => {
  const on = execFn("ternaryPushOverflow", (ctx) => ({ flag: { kind: "bool", t: ctx.Bool.val(true) } }));
  assert.equal(constNum(on.ret, "ternaryPushOverflow(true)"), 908);
  assert.ok(on.degradations.some((d) => d.includes("push beyond bounded array slots")));
  assertNoFalseAssumption(on, "ternaryPushOverflow(true)");

  const off = execFn("ternaryPushOverflow", (ctx) => ({ flag: { kind: "bool", t: ctx.Bool.val(false) } }));
  assert.equal(constNum(off.ret, "ternaryPushOverflow(false)"), 709);
  assert.deepEqual(off.degradations, []);
  assertNoFalseAssumption(off, "ternaryPushOverflow(false)");
});

test("verif #10071: push at a concrete length beyond modeled slots lands in the right slot", () => {
  const r = execFn("pushBeyondModeledSlots", (ctx) => ({
    a: {
      kind: "arr",
      elems: [
        { kind: "num", t: ctx.Real.val(1) },
        { kind: "num", t: ctx.Real.val(2) },
      ],
      len: ctx.Real.val(5),
    },
  }));
  assert.equal(constNum(r.ret, "pushBeyondModeledSlots"), 69);
  assert.deepEqual(r.degradations, []);
  assert.deepEqual(r.assumptions, []);
});
