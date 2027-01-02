/**
 * #10049 — Term.eq/neq constant folding.
 *
 * foldCmp omitted the "=" case, so every comparison defaulted to ">=":
 * 5.eq(4) folded to true and 5.neq(4) to false. Equality and every ordering
 * operator must fold exactly on constants and fall through to the app form
 * for symbolic operands.
 *
 * Independent of #10028: every case here folds without the Int→Real constant
 * re-fold (Int equality compares the Int literals directly; ordering uses
 * Real literals, so no ToReal(Int) wrapper is involved). Mixed Int/Real
 * comparison folding belongs to #10028's test, not this one.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { newCtx, smt2Of } from "../verif/terms.js";
import type { Term } from "../verif/terms.js";

function foldedBool(t: Term, label: string): boolean {
  assert.equal(t.sort, "Bool", `${label}: Bool sort`);
  assert.equal(typeof t.c, "boolean", `${label}: expected folded literal, got ${String(t)}`);
  assert.equal(String(t), String(t.c), `${label}: prints as literal`);
  return t.c as boolean;
}

function symbolicBool(t: Term, label: string): Term {
  assert.equal(t.sort, "Bool", `${label}: Bool sort`);
  assert.equal(t.c, undefined, `${label}: symbolic operand must not fold (got ${String(t)})`);
  return t;
}

test("verif #10049: Int eq/neq fold for equal and unequal constants", () => {
  const ctx = newCtx();
  const five = ctx.Int.val(5);
  const four = ctx.Int.val(4);
  assert.equal(foldedBool(five.eq(five), "5.eq(5)"), true);
  assert.equal(foldedBool(five.eq(four), "5.eq(4)"), false);
  assert.equal(foldedBool(five.neq(four), "5.neq(4)"), true);
  assert.equal(foldedBool(five.neq(five), "5.neq(5)"), false);
});

test("verif #10049: Real eq/neq fold for equal and unequal constants", () => {
  const ctx = newCtx();
  const a = ctx.Real.val(2.5);
  const b = ctx.Real.val(1.5);
  assert.equal(foldedBool(a.eq(a), "2.5.eq(2.5)"), true);
  assert.equal(foldedBool(a.eq(b), "2.5.eq(1.5)"), false);
  assert.equal(foldedBool(a.neq(b), "2.5.neq(1.5)"), true);
  assert.equal(foldedBool(a.neq(a), "2.5.neq(2.5)"), false);
});

test("verif #10049: Bool eq/neq fold for equal and unequal constants", () => {
  const ctx = newCtx();
  const t = ctx.Bool.val(true);
  const f = ctx.Bool.val(false);
  assert.equal(foldedBool(t.eq(t), "true.eq(true)"), true);
  assert.equal(foldedBool(t.eq(f), "true.eq(false)"), false);
  assert.equal(foldedBool(f.eq(t), "false.eq(true)"), false);
  assert.equal(foldedBool(t.neq(f), "true.neq(false)"), true);
  assert.equal(foldedBool(t.neq(t), "true.neq(true)"), false);
});

test("verif #10049: String eq/neq fold for equal and unequal constants", () => {
  const ctx = newCtx();
  const a = ctx.String.val("a");
  const b = ctx.String.val("b");
  assert.equal(foldedBool(a.eq(a), "'a'.eq('a')"), true);
  assert.equal(foldedBool(a.eq(b), "'a'.eq('b')"), false);
  assert.equal(foldedBool(a.neq(b), "'a'.neq('b')"), true);
  assert.equal(foldedBool(a.neq(a), "'a'.neq('a')"), false);
});

test("verif #10049: Real ordering folds in both directions", () => {
  const ctx = newCtx();
  const r1 = ctx.Real.val(2.5);
  const r2 = ctx.Real.val(1.5);
  assert.equal(foldedBool(r1.lt(r2), "2.5.lt(1.5)"), false);
  assert.equal(foldedBool(r2.lt(r1), "1.5.lt(2.5)"), true);
  assert.equal(foldedBool(r1.lt(r1), "2.5.lt(2.5)"), false);
  assert.equal(foldedBool(r1.le(r1), "2.5.le(2.5)"), true);
  assert.equal(foldedBool(r1.le(r2), "2.5.le(1.5)"), false);
  assert.equal(foldedBool(r2.le(r1), "1.5.le(2.5)"), true);
  assert.equal(foldedBool(r1.gt(r2), "2.5.gt(1.5)"), true);
  assert.equal(foldedBool(r1.gt(r1), "2.5.gt(2.5)"), false);
  assert.equal(foldedBool(r1.ge(r1), "2.5.ge(2.5)"), true);
  assert.equal(foldedBool(r1.ge(r2), "2.5.ge(1.5)"), true);
  assert.equal(foldedBool(r2.ge(r1), "1.5.ge(2.5)"), false);
});

test("verif #10049: symbolic operands fall through to the app form", () => {
  const ctx = newCtx();
  const x = ctx.Int.const("x");
  const y = ctx.Int.const("y");
  const eqXY = symbolicBool(x.eq(y), "x.eq(y)");
  assert.match(smt2Of(ctx, [eqXY]).smt2, /\(= x y\)/);
  const eqX5 = symbolicBool(x.eq(ctx.Int.val(5)), "x.eq(5)");
  assert.match(smt2Of(ctx, [eqX5]).smt2, /\(= x 5\)/);
  const neqXY = symbolicBool(x.neq(y), "x.neq(y)");
  assert.match(smt2Of(ctx, [neqXY]).smt2, /\(not \(= x y\)\)/);
  // symbolic identity folds (Real sorts avoid the Int→Real wrapper)
  assert.equal(foldedBool(x.eq(x), "x.eq(x)"), true);
  assert.equal(foldedBool(x.neq(x), "x.neq(x)"), false);
  const r = ctx.Real.const("r");
  assert.equal(foldedBool(r.le(r), "r.le(r)"), true);
  assert.equal(foldedBool(r.lt(r), "r.lt(r)"), false);

  const s = ctx.String.const("s");
  const seq = symbolicBool(s.eq(ctx.String.val("a")), "s.eq('a')");
  assert.match(smt2Of(ctx, [seq]).smt2, /\(= s "a"\)/);
  const sneq = symbolicBool(s.neq(ctx.String.val("a")), "s.neq('a')");
  assert.match(smt2Of(ctx, [sneq]).smt2, /\(distinct s "a"\)/);

  const bx = ctx.Bool.const("bx");
  const by = ctx.Bool.const("by");
  symbolicBool(bx.eq(by), "bx.eq(by)");
  symbolicBool(bx.neq(by), "bx.neq(by)");
  assert.equal(foldedBool(bx.eq(bx), "bx.eq(bx)"), true);
});
