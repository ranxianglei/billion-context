/**
 * #10027 — verif translator Array.prototype.splice removed element.
 *
 * The translator returned elems[0] for the removed element regardless of the
 * requested index, so `[10, 20, 30].splice(1, 1)[0]` folded to 10 (real JS:
 * 20). The removed element must be the element at the splice index (an ite
 * chain over the slot index, guarded by len > i).
 *
 * Solver-free: direct translateFunction probes + constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import { spliceSymbolic, spliceSymbolicLen } from "./fixtures/verif-array-splice.js";

const file = resolve(import.meta.dirname, "fixtures/verif-array-splice.ts");

type Ctx = ReturnType<typeof newCtx>;
type NumTerm = { c?: number; toString(): string };

function probe(fn: string, params: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret, `${fn} returns a value`);
  return r.ret;
}

function constNum(v: SymVal, label: string): number {
  assert.equal(v.kind, "num", `${label} returns a number term`);
  const t = (v as { t: NumTerm }).t;
  assert.equal(typeof t.c, "number", `${label} folds to a numeric constant (got ${String(t)})`);
  return t.c as number;
}

const arrParam = (ctx: Ctx, elems: number[]): SymVal => ({
  kind: "arr",
  elems: elems.map((n) => ({ kind: "num", t: ctx.Real.val(n) })),
  len: ctx.Real.val(elems.length),
});

test("verif #10027: constant-index splice returns the removed element", () => {
  const cases: [string, number, number][] = [
    ["spliceConst0", 0, 10],
    ["spliceConst1", 1, 20],
    ["spliceConst2", 2, 30],
  ];
  for (const [fn, i, expected] of cases) {
    const real = [10, 20, 30].splice(i, 1)[0];
    assert.equal(real, expected, `sanity: real JS agrees for ${fn}`);
    assert.equal(constNum(probe(fn), fn), expected, `${fn} returns the element at index ${i}`);
  }
});

test("verif #10027: symbolic index is modeled correctly at 0/1/2", () => {
  for (const i of [0, 1, 2]) {
    const ret = probe("spliceSymbolic", (ctx) => ({
      a: arrParam(ctx, [10, 20, 30]),
      i: { kind: "num", t: ctx.Real.val(i) },
    }));
    const expected = spliceSymbolic([10, 20, 30], i);
    assert.equal(constNum(ret, `spliceSymbolic(${i})`), expected, `symbolic splice at i=${i}`);
  }
});

test("verif #10027: unconstrained symbolic index yields a guarded ite term, not a constant", () => {
  const ret = probe("spliceSymbolic", (ctx) => ({
    a: arrParam(ctx, [10, 20, 30]),
    i: { kind: "num", t: ctx.Real.const("i") },
  }));
  assert.equal(ret.kind, "num", "symbolic splice returns a numeric term");
  const expr = String((ret as { t: NumTerm }).t);
  assert.ok(!/^\d+\.0$/.test(expr), `symbolic index must not fold to a constant (got ${expr})`);
  assert.ok(expr.includes("(> 3.0 i)"), `removed element is guarded by len > i (got ${expr})`);
  assert.ok(expr.includes("(= i 1.0)") && expr.includes("20.0"), `ite chain selects the slot at i (got ${expr})`);
});

test("verif #10027: out-of-range index removes nothing (length 0)", () => {
  assert.equal(constNum(probe("spliceOutOfRangeLen"), "spliceOutOfRangeLen"), 0);
  for (const i of [3, 4]) {
    const ret = probe("spliceSymbolicLen", (ctx) => ({
      a: arrParam(ctx, [10, 20, 30]),
      i: { kind: "num", t: ctx.Real.val(i) },
    }));
    assert.equal(spliceSymbolicLen([10, 20, 30], i), 0, `sanity: real JS agrees at i=${i}`);
    assert.equal(constNum(ret, `spliceSymbolicLen(${i})`), 0, `out-of-range removed length at i=${i}`);
  }
});

test("verif #10027: post-splice array length and contents unchanged", () => {
  assert.equal(constNum(probe("spliceArrayAfterLen"), "spliceArrayAfterLen"), 2);
  assert.equal(constNum(probe("spliceArrayAfterContents"), "spliceArrayAfterContents"), 1030);
});
