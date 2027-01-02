/**
 * #10256 — verif translator Math.round exactness.
 *
 * Math.round was modelled as to_int(x + 0.5) for every argument, so constants
 * folded through JS double addition and landed on the wrong side of the half
 * boundary (0.49999999999999994 → 1, JS 0) or on the next integer for large
 * integers (4503599627370497 → 4503599627370498, JS 4503599627370497).
 * Constants now fold with JS Math.round exactly; Int-sorted symbolic values
 * round to themselves; non-representable constants degrade loudly.
 *
 * Solver-free: only translateFunction probes + term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import type { Term } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-math-round-boundary.ts");

type Ctx = ReturnType<typeof newCtx>;
type NumTerm = Term & { c?: number | string | boolean };

function probe(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, degradations };
}

function probeConst(fn: string): number {
  const { r, degradations } = probe(fn);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a numeric term`);
  const t = (r.ret as { kind: "num"; t: NumTerm }).t;
  assert.equal(typeof t.c, "number", `${fn} produces a constant term (got ${String(t)})`);
  assert.match(String(t), /^-?\d+\.0$/, `${fn} prints an integral Real literal`);
  return t.c as number;
}

const CONSTANT_CASES: [string, number][] = [
  ["roundBelowHalf", 0],
  ["roundHalfUp", 1],
  ["roundTwoPointFive", 3],
  ["roundHalfDownNegative", -2],
  ["roundNegOnePointFive", -1],
  ["roundNegZeroHalf", 0],
  ["roundLargeInt", 4503599627370497],
  ["roundLargeIntNegative", -4503599627370497],
  ["roundMaxSafeInteger", 9007199254740991],
  ["roundTinyDenormal", 0],
];

for (const [fn, expected] of CONSTANT_CASES) {
  test(`verif #10256: ${fn} folds to the exact JS Math.round value ${expected}`, () => {
    assert.equal(probeConst(fn), expected, `${fn} must agree with JS Math.round`);
  });
}

test("verif #10256: JS Math.round reference agrees with the constant table", () => {
  const inputs: [number, number][] = [
    [0.49999999999999994, 0],
    [0.5, 1],
    [2.5, 3],
    [-2.5, -2],
    [-1.5, -1],
    [-0.5, -0],
    [4503599627370497, 4503599627370497],
    [-4503599627370497, -4503599627370497],
    [9007199254740991, 9007199254740991],
    [5e-324, 0],
  ];
  for (const [input, expected] of inputs) {
    assert.equal(Math.round(input), expected, `JS Math.round(${input})`);
  }
});

test("verif #10256: roundHugeConstant degrades loudly instead of emitting an inexact literal", () => {
  const { r, degradations } = probe("roundHugeConstant");
  assert.equal(degradations.length, 1, `one degradation expected (got: ${degradations.join("; ")})`);
  assert.match(degradations[0], /Math\.round/);
  assert.ok(r.ret && r.ret.kind === "any", "degraded Math.round yields any");
});

test("verif #10256: symbolic Real stays on the exact-real to_int formula", () => {
  const { r, degradations } = probe("roundSymbolicReal", (ctx) => ({
    x: { kind: "num", t: ctx.Real.const("x") },
  }));
  assert.deepEqual(degradations, [], `no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", "symbolic round returns a numeric term");
  const t = (r.ret as { kind: "num"; t: NumTerm }).t;
  assert.equal(typeof t.c, "undefined", "symbolic round is not a constant");
  assert.ok(String(t).includes("to_int"), "Real rounding lowers through to_int");
  assert.ok(String(t).includes("0.5"), "Real rounding adds the half step");
});

test("verif #10256: symbolic Int rounds to itself without to_int", () => {
  const { r, degradations } = probe("roundSymbolicInt", (ctx) => ({
    x: { kind: "num", t: ctx.Int.const("x") },
  }));
  assert.deepEqual(degradations, [], `no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", "Int round returns a numeric term");
  const t = (r.ret as { kind: "num"; t: NumTerm }).t;
  assert.equal(typeof t.c, "undefined", "Int round stays symbolic");
  assert.ok(!String(t).includes("to_int"), "Int round needs no to_int");
  assert.equal(String(t), "(to_real x)", "Int round is the identity lifted to Real");
});
