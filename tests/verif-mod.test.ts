/**
 * #10052 — verif translator `%` semantics.
 *
 * terms.mod emitted `(mod N 3.0)` with Real children into an Int-sorted SMT
 * application (sort-invalid), and SMT (mod a b) is always non-negative for
 * b != 0 (0 <= mod(a,b) < |b|; mod(a,0) is underspecified) while JS % takes the
 * DIVIDEND's sign (-5 % 3 = -2, SMT (mod -5 3) = 1).
 * Constant operands must fold to the exact JS result; symbolic operands get an
 * exact Int term only when both sides are provably integral, otherwise the
 * translation degrades loudly. A zero divisor is JS NaN and must degrade.
 *
 * Solver-free: translateFunction probes, term inspection, and a small
 * evaluator over the emitted term.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import type { Context, Term } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-mod.ts");

interface TNode {
  op: string;
  sort: string;
  c?: number | string | boolean;
  kids: readonly TNode[];
}

const node = (t: Term): TNode => t as unknown as TNode;

function unsupportedFree(degs: string[]): string[] {
  return degs.filter((d) => !d.startsWith("template"));
}

function evalTerm(t: TNode, env: Record<string, number>): number | boolean {
  if (t.kids.length === 0) {
    if (typeof t.c === "number" || typeof t.c === "boolean") return t.c;
    if (t.op in env) return env[t.op]!;
    throw new Error(`unbound leaf ${t.op} (${t.sort})`);
  }
  if (t.op === "ite") {
    return evalTerm(t.kids[0]!, env) ? evalTerm(t.kids[1]!, env) : evalTerm(t.kids[2]!, env);
  }
  const fn = t.kids[0]!.op;
  const args = t.kids.slice(1).map((k) => evalTerm(k, env)) as number[];
  switch (fn) {
    case ">=": return args[0]! >= args[1]!;
    case "<": return args[0]! < args[1]!;
    case "-": return args.length === 1 ? -args[0]! : args[0]! - args[1]!;
    case "mod": return args[0]! % args[1]!; // both args non-negative here
    default: throw new Error(`unsupported op ${fn}`);
  }
}

/** Walk the term: no Real child may sit inside an Int-sorted mod, and Int
 *  literals must print as integers. */
function assertSortValid(root: TNode, label: string): void {
  const seen = new Set<TNode>();
  const walk = (t: TNode): void => {
    if (seen.has(t)) return;
    seen.add(t);
    if (t.kids.length && t.kids[0]!.op === "mod" && t.sort === "Int") {
      for (const arg of t.kids.slice(1)) {
        assert.equal(arg.sort, "Int", `${label}: mod argument must be Int (got ${arg.sort} in ${String(t.op)})`);
      }
    }
    if (t.sort === "Int" && t.kids.length === 0 && typeof t.c === "number") {
      assert.ok(Number.isInteger(t.c), `${label}: Int literal ${t.op} must be integral`);
      assert.match(t.op, /^-?\d+$/, `${label}: Int literal must print as an integer`);
    }
    for (const k of t.kids) walk(k);
  };
  walk(root);
}

function probeNum(fn: string, params: Record<string, SymVal>, ctx: Context = newCtx()): TNode {
  const r = translateFunction({ file, function: fn, params, ctx }).exec();
  assert.deepEqual(unsupportedFree(r.degradations), [], `${fn}: no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a numeric term`);
  const t = node((r.ret as { kind: "num"; t: Term }).t);
  assertSortValid(t, fn);
  return t;
}

const CONST_CASES: [string, number][] = [
  ["remNegPos", -5 % 3],
  ["remPosNeg", 5 % -3],
  ["remNegNeg", -5 % -3],
  ["remPosPos", 5 % 3],
  ["remZeroDividend", 0 % 3],
  ["remFracDividend", 5.5 % 2],
  ["remFracDivisor", 5 % 2.5],
];

for (const [fn, expected] of CONST_CASES) {
  test(`verif #10052: ${fn} folds to JS ${expected}`, () => {
    const t = probeNum(fn, {});
    assert.equal(typeof t.c, "number", `${fn}: constant fold`);
    assert.equal(t.c, expected, `${fn}: JS value`);
    assert.equal(Number(t.op), expected, `${fn}: printed value matches`);
  });
}

test("verif #10052: constant remainder is exact for negative dividends", () => {
  assert.equal(probeNum("remNegPos", {}).c, -2);
  assert.equal(probeNum("remPosNeg", {}).c, 2);
});

test("verif #10052: % by zero degrades instead of folding NaN", () => {
  const ctx = newCtx();
  const r = translateFunction({ file, function: "remZeroDivisor", params: {}, ctx }).exec();
  assert.ok(
    r.degradations.some((d) => d.includes("remainder by zero")),
    `expected a remainder-by-zero degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "any", "NaN result degrades to an opaque value");
});

test("verif #10052: symbolic Int % constant builds a sort-valid exact term", () => {
  const ctx = newCtx();
  const x = ctx.Int.const("x");
  const t = probeNum("remSymbolicConst", { x: { kind: "num", t: x } }, ctx);
  assert.equal(t.sort, "Int", "remainder term is Int-sorted");
  assert.equal(typeof t.c, "undefined", "stays symbolic");
  assert.ok(t.kids.length > 0, "builds an SMT term, not a constant");
  for (const v of [-7, -5, -3, -1, 0, 1, 2, 3, 5, 7]) {
    assert.equal(evalTerm(t, { x: v }), v % 3, `(${v}) % 3`);
  }
});

test("verif #10052: symbolic Int % symbolic Int matches JS on both dividend signs", () => {
  const ctx = newCtx();
  const x = ctx.Int.const("x");
  const y = ctx.Int.const("y");
  const t = probeNum("remSymbolicBoth", { x: { kind: "num", t: x }, y: { kind: "num", t: y } }, ctx);
  assert.equal(t.sort, "Int", "remainder term is Int-sorted");
  for (const a of [-7, -5, -1, 0, 1, 5, 7]) {
    for (const b of [-4, -3, 2, 4]) {
      assert.equal(evalTerm(t, { x: a, y: b }), a % b, `${a} % ${b}`);
    }
  }
});

test("verif #10052: symbolic Real operand degrades loudly (no Real inside mod)", () => {
  for (const [fn, params] of [
    ["remSymbolicConst", { x: "Real" }],
    ["remSymbolicBoth", { x: "Int", y: "Real" }],
  ] as [string, Record<string, "Int" | "Real">][]) {
    const ctx = newCtx();
    const p: Record<string, SymVal> = {};
    for (const [name, sort] of Object.entries(params)) {
      p[name] = { kind: "num", t: sort === "Int" ? ctx.Int.const(name) : ctx.Real.const(name) };
    }
    const r = translateFunction({ file, function: fn, params: p, ctx }).exec();
    assert.ok(
      r.degradations.some((d) => d.includes("remainder needs integer operands")),
      `${fn}/${JSON.stringify(params)}: expected integer-operand degradation (got: ${r.degradations.join("; ") || "none"})`,
    );
    assert.equal(r.ret?.kind, "any", `${fn}: degraded remainder yields an opaque value`);
  }
});

test("verif #10052: terms.mod folds JS sign semantics and refuses Real/symbolic-zero misuse", () => {
  const ctx = newCtx();
  const folded = (a: Term, b: Term): number => {
    const r = a.mod(b);
    assert.equal(r.sort, "Int");
    assert.equal(typeof r.c, "number");
    assertSortValid(node(r), "mod");
    return r.c as number;
  };
  assert.equal(folded(ctx.Int.val(-5), ctx.Int.val(3)), -2);
  assert.equal(folded(ctx.Int.val(5), ctx.Int.val(-3)), 2);
  assert.equal(folded(ctx.Int.val(-5), ctx.Int.val(-3)), -2);
  assert.equal(folded(ctx.Real.val(5), ctx.Real.val(3)), 2);
  assert.throws(() => ctx.Real.val(5.5).mod(ctx.Int.val(2)), /mod requires integer operands/, "fractional Real constant is refused");
  assert.throws(() => ctx.Real.const("n").mod(ctx.Int.val(3)), /mod requires integer operands/, "symbolic Real is refused");
  assert.throws(() => ctx.Int.val(5).mod(ctx.Int.val(0)), /mod divisor is 0/, "zero divisor (JS NaN) is refused");
});
