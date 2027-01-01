/**
 * #10028 — verif translator ToInt constant folding.
 *
 * ToInt treated a fractional Real constant as already integral, so
 * Math.floor(10000.5) folded to "(to_real 10000.5)" (fractional Int literal,
 * sort-invalid SMT), Math.ceil(2.1) folded to 2.1 and Math.trunc(2.1) to 2.1.
 * SMT-LIB to_int is floor (toward -inf); ToInt must fold constants with
 * Math.floor and ToReal must re-fold integral constants to Real literals.
 *
 * Solver-free: only translateFunction probes + constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import type { Term } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-math-round.ts");

type NumTerm = Term & { c?: number | string | boolean };

function assertSortValid(root: Term, label: string): void {
  const seen = new Set<Term>();
  const walk = (t: Term): void => {
    if (seen.has(t)) return;
    seen.add(t);
    if (t.sort === "Int" && t.kids.length === 0) {
      const c = (t as NumTerm).c;
      if (typeof c === "number") {
        assert.ok(Number.isInteger(c), `${label}: Int literal ${String(t)} must be an integer`);
      }
      assert.match(String(t), /^-?\d+$/, `${label}: Int literal must print as an integer`);
    }
    for (const k of t.kids) walk(k);
  };
  walk(root);
}

function probeNum(fn: string, params: Record<string, SymVal> = {}): NumTerm {
  const ctx = newCtx();
  const { exec } = translateFunction({ file, function: fn, params, ctx });
  const r = exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a numeric term`);
  const t = (r.ret as { kind: "num"; t: NumTerm }).t;
  assertSortValid(t, fn);
  return t;
}

const CONSTANT_CASES: [string, number][] = [
  ["floorPos", 10000],
  ["floorNeg", -3],
  ["ceilPos", 3],
  ["ceilNeg", -2],
  ["truncPos", 2],
  ["truncNeg", -2],
  ["roundHalfUp", 3],
  ["roundHalfDownNegative", -2],
  ["nestedMath", 3],
];

for (const [fn, expected] of CONSTANT_CASES) {
  test(`verif #10028: ${fn} folds to ${expected}`, () => {
    const t = probeNum(fn);
    assert.equal(typeof t.c, "number", `${fn} produces a constant term`);
    assert.equal(t.c, expected, `${fn} value`);
    assert.ok(Number.isInteger(t.c as number), `${fn} result is integral`);
    assert.match(String(t), /^-?\d+\.0$/, `${fn} prints an integral Real literal`);
    assert.equal(Number(String(t)), expected, `${fn} printed value matches`);
  });
}

test("verif #10028: ToInt floors constant Real inputs into integral Int literals", () => {
  const ctx = newCtx();
  const cases: [number, number][] = [
    [10000.5, 10000],
    [2.1, 2],
    [2.7, 2],
    [-2.1, -3],
    [-2.7, -3],
    [3, 3],
  ];
  for (const [input, expected] of cases) {
    const i = ctx.ToInt(ctx.Real.val(input));
    assert.equal(i.sort, "Int", `ToInt(${input}) has Int sort`);
    assert.equal(i.c, expected, `ToInt(${input}) value`);
    assert.equal(String(i), String(expected), `ToInt(${input}) literal`);
    assertSortValid(i, `ToInt(${input})`);
    const r = ctx.ToReal(i);
    assert.equal(r.sort, "Real", `ToReal(ToInt(${input})) has Real sort`);
    assert.equal(r.c, expected, `ToReal(ToInt(${input})) value`);
    assert.equal(String(r), `${expected}.0`, `ToReal(ToInt(${input})) literal`);
  }
});

test("verif #10028: ToReal does not fold a non-integral Int term into a Real constant", () => {
  const ctx = newCtx();
  const bogus = ctx.String.val("7.9").toInt();
  assert.equal(bogus.sort, "Int");
  assert.equal(bogus.c, 7.9, "String.toInt() records the non-integral Number value");
  const r = ctx.ToReal(bogus);
  assert.equal(r.sort, "Real");
  assert.equal(typeof r.c, "undefined", "non-integral Int literal must not become a Real constant");
  assert.equal(String(r), "(to_real 7.9)", "ToReal stays an application over the Int term");

  const floored = ctx.ToReal(ctx.ToInt(ctx.Real.val(10000.5)));
  assert.equal(floored.sort, "Real");
  assert.equal(floored.c, 10000, "integral Int constant still folds");
  assert.match(String(floored), /^-?\d+\.0$/);
});

test("verif #10028: symbolic floor/ceil/trunc/round stay sort-valid and use to_int", () => {
  for (const fn of ["floorSymbolic", "ceilSymbolic", "truncSymbolic", "roundSymbolic"]) {
    const ctx = newCtx();
    const x = ctx.Real.const("x");
    const t = probeNum(fn, { x: { kind: "num", t: x } });
    assert.equal(typeof t.c, "undefined", `${fn} stays symbolic`);
    assert.ok(String(t).includes("to_int"), `${fn} lowers the Real to Int via to_int`);
  }
});
