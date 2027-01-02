/**
 * #10129 — verif translator Array.prototype.indexOf/includes ignore fromIndex.
 *
 * Both branches dropped the second argument, so `[1,2,1].indexOf(1, 1)` folded
 * to 0 (the `=== 2` repro folded false; real JS is true). JS applies
 * ToIntegerOrInfinity(fromIndex) against the array length: omitted/undefined
 * and NaN are 0, fractions truncate toward zero, negative indices wrap via
 * length + from (clamped at 0), and >= length searches nothing (-1 / false).
 * Symbolic starts/elements stay symbolic; unmodelable inputs degrade loudly.
 *
 * Solver-free: direct translateFunction probes over the fixture.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import {
  reproIndexOfFrom,
  indexOfOmitted,
  indexOfFrom,
  indexOfUndefined,
  includesOmitted,
  includesUndefined,
  includesFrom,
  arrayIndexOfSymbolic,
  arrayIncludesSymbolic,
} from "./fixtures/verif-array-indexof.js";

const file = resolve(import.meta.dirname, "fixtures/verif-array-indexof.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { c?: number | string | boolean; op?: string; kids?: readonly Node[]; toString(): string };

function probe(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { ctx, ret: r.ret, degradations };
}

function numConst(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal>, expected: number, label: string): void {
  const { ret, degradations } = probe(fn, makeParams);
  assert.deepEqual(degradations, [], `${label}: no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(ret && ret.kind === "num", `${label}: numeric result`);
  const t = (ret as { kind: "num"; t: Node }).t;
  assert.equal(t.c, expected, `${label}: expected ${expected} (got ${String(t)})`);
}

function boolConst(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal>, expected: boolean, label: string): void {
  const { ret, degradations } = probe(fn, makeParams);
  assert.deepEqual(degradations, [], `${label}: no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(ret && ret.kind === "bool", `${label}: boolean result`);
  const t = (ret as { kind: "bool"; t: Node }).t;
  assert.equal(t.c, expected, `${label}: expected ${String(expected)} (got ${String(t)})`);
}

function fromNum(from: number): (ctx: Ctx) => Record<string, SymVal> {
  return (ctx) => ({ from: { kind: "num", t: ctx.Real.val(from) } });
}

test("verif #10129: repro [1,2,1].indexOf(1, 1) === 2 folds true", () => {
  boolConst("reproIndexOfFrom", () => ({}), true, "repro");
});

test("verif #10129: indexOf omitted/undefined/0/positive fromIndex", () => {
  numConst("indexOfOmitted", () => ({}), 0, "omitted -> from 0");
  numConst("indexOfUndefined", () => ({}), 0, "explicit undefined -> from 0");
  numConst("indexOfFrom", fromNum(0), 0, "from 0");
  numConst("indexOfFrom", fromNum(1), 2, "from 1");
  numConst("indexOfFrom", fromNum(2), 2, "from 2");
});

test("verif #10129: indexOf fromIndex out of bounds returns -1", () => {
  numConst("indexOfFrom", fromNum(3), -1, "from == length");
  numConst("indexOfFrom", fromNum(10), -1, "from > length");
  numConst("indexOfFrom", fromNum(Infinity), -1, "from Infinity");
});

test("verif #10129: indexOf negative fromIndex wraps via length + from, clamped at 0", () => {
  numConst("indexOfFrom", fromNum(-1), 2, "from -1 -> len-1");
  numConst("indexOfFrom", fromNum(-2), 2, "from -2 -> len-2");
  numConst("indexOfFrom", fromNum(-3), 0, "from -3 -> 0");
  numConst("indexOfFrom", fromNum(-10), 0, "from -10 clamps to 0");
  numConst("indexOfFrom", fromNum(-Infinity), 0, "-Infinity clamps to 0");
});

test("verif #10129: indexOf NaN and fractional fromIndex follow ToIntegerOrInfinity", () => {
  numConst("indexOfFrom", fromNum(NaN), 0, "NaN -> 0");
  numConst("indexOfFrom", fromNum(1.9), 2, "1.9 truncates to 1");
  numConst("indexOfFrom", fromNum(2.7), 2, "2.7 truncates to 2");
  numConst("indexOfFrom", fromNum(3.1), -1, "3.1 truncates to 3 (>= len)");
  numConst("indexOfFrom", fromNum(-1.9), 2, "-1.9 truncates to -1");
  numConst("indexOfFrom", fromNum(-0.5), 0, "-0.5 truncates to 0");
});

test("verif #10129: includes honors fromIndex with the same JS normalization", () => {
  boolConst("includesOmitted", () => ({}), true, "includes omitted");
  boolConst("includesUndefined", () => ({}), true, "includes explicit undefined");
  boolConst("includesFrom", fromNum(0), true, "includes from 0 finds 2 at index 1");
  boolConst("includesFrom", fromNum(1), true, "includes from 1 finds 2 at index 1");
  boolConst("includesFrom", fromNum(2), false, "includes from 2 skips index 1");
  boolConst("includesFrom", fromNum(3), false, "includes from == length");
  boolConst("includesFrom", fromNum(-2), true, "includes from -2 starts at index 1");
  boolConst("includesFrom", fromNum(-1), false, "includes from -1 only scans last element");
  boolConst("includesFrom", fromNum(NaN), true, "includes NaN -> 0");
  boolConst("includesFrom", fromNum(1.9), true, "includes 1.9 truncates to 1");
  boolConst("includesFrom", fromNum(Infinity), false, "includes Infinity");
});

test("verif #10129: symbolic fromIndex stays symbolic, never silently constant-folded", () => {
  const { ret, degradations } = probe("indexOfFrom", (ctx) => ({
    from: { kind: "num", t: ctx.Real.const("from") },
  }));
  assert.deepEqual(degradations, [], `symbolic fromIndex must not degrade (got: ${degradations.join("; ")})`);
  assert.ok(ret && ret.kind === "num", "indexOf with symbolic fromIndex returns a numeric term");
  assert.equal((ret as { kind: "num"; t: Node }).t.c, undefined, "symbolic fromIndex must not fold to a constant");

  const inc = probe("includesFrom", (ctx) => ({
    from: { kind: "num", t: ctx.Real.const("from") },
  }));
  assert.deepEqual(inc.degradations, [], `symbolic includes fromIndex must not degrade (got: ${inc.degradations.join("; ")})`);
  assert.ok(inc.ret && inc.ret.kind === "bool", "includes with symbolic fromIndex returns a boolean term");
  assert.equal((inc.ret as { kind: "bool"; t: Node }).t.c, undefined, "symbolic includes fromIndex must not fold");
});

test("verif #10129: symbolic array elements/needle/fromIndex stay symbolic", () => {
  const arrParams = (ctx: Ctx): Record<string, SymVal> => ({
    arr: {
      kind: "arr",
      elems: [
        { kind: "num", t: ctx.Real.const("x0") },
        { kind: "num", t: ctx.Real.const("x1") },
      ],
      len: ctx.Real.val(2),
    },
    needle: { kind: "num", t: ctx.Real.const("needle") },
    from: { kind: "num", t: ctx.Real.const("from") },
  });
  const idx = probe("arrayIndexOfSymbolic", arrParams);
  assert.deepEqual(idx.degradations, [], `symbolic elements must not degrade (got: ${idx.degradations.join("; ")})`);
  assert.ok(idx.ret && idx.ret.kind === "num", "symbolic array indexOf returns a numeric term");
  assert.equal((idx.ret as { kind: "num"; t: Node }).t.c, undefined, "symbolic array indexOf must not fold");
  const inc = probe("arrayIncludesSymbolic", arrParams);
  assert.deepEqual(inc.degradations, [], `symbolic elements includes must not degrade (got: ${inc.degradations.join("; ")})`);
  assert.ok(inc.ret && inc.ret.kind === "bool", "symbolic array includes returns a boolean term");
  assert.equal((inc.ret as { kind: "bool"; t: Node }).t.c, undefined, "symbolic array includes must not fold");
});

test("verif #10129: fromIndex ToNumber coercion for null/bool/constant string", () => {
  numConst("indexOfFrom", () => ({ from: { kind: "null" } }), 0, "null -> 0");
  numConst("indexOfFrom", (ctx) => ({ from: { kind: "bool", t: ctx.Bool.val(true) } }), 2, "true -> 1");
  numConst("indexOfFrom", (ctx) => ({ from: { kind: "str", t: ctx.String.val("1") } }), 2, 'string "1" -> 1');
  numConst("indexOfFrom", (ctx) => ({ from: { kind: "str", t: ctx.String.val("abc") } }), 0, 'non-numeric string -> NaN -> 0');
  boolConst("includesFrom", (ctx) => ({ from: { kind: "str", t: ctx.String.val("2") } }), false, 'includes string "2" -> 2');
});

test("verif #10129: unmodelable fromIndex degrades loudly and returns any", () => {
  const idx = probe("indexOfFrom", () => ({ from: { kind: "any" } }));
  assert.ok(idx.ret && idx.ret.kind === "any", "non-numeric indexOf fromIndex yields an opaque value");
  assert.ok(
    idx.degradations.some((d) => d.includes("indexOf")),
    `indexOf degradation expected (got: ${idx.degradations.join("; ") || "none"})`,
  );
  const inc = probe("includesFrom", (ctx) => ({ from: { kind: "str", t: ctx.String.const("symFrom") } }));
  assert.ok(inc.ret && inc.ret.kind === "any", "non-constant string includes fromIndex yields an opaque value");
  assert.ok(
    inc.degradations.some((d) => d.includes("includes")),
    `includes degradation expected (got: ${inc.degradations.join("; ") || "none"})`,
  );
});

test("verif #10129: fixtures replay real JS semantics", () => {
  assert.equal(reproIndexOfFrom(), true);
  assert.equal(indexOfOmitted(), 0);
  assert.equal(indexOfFrom(1), 2);
  assert.equal(indexOfFrom(-1), 2);
  assert.equal(indexOfFrom(NaN), 0);
  assert.equal(indexOfUndefined(), 0);
  assert.equal(includesOmitted(), true);
  assert.equal(includesUndefined(), true);
  assert.equal(includesFrom(2), false);
  assert.equal(includesFrom(-1), false);
  assert.equal(arrayIndexOfSymbolic([1, 2, 1], 1, 1), 2);
  assert.equal(arrayIncludesSymbolic([1, 2, 1], 2, 2), false);
});
