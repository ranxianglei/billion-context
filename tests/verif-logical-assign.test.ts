/**
 * #9845 — verif translator silently no-ops logical assignment operators.
 *
 * Baseline: ??=, ||=, &&= fell through evalBinary's assignment arms into
 * applyBinop, which returned {kind:"any"} WITHOUT writeLValue, evaluated the
 * RHS eagerly, and recorded zero degradations.
 *
 * Solver-free regression: concrete branch checks + structural checks for
 * symbolic/tagged left values.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-logical-assign.ts");

type Ctx = import("../verif/terms.js").Context;
type SymVal = import("../verif/symbolic.js").SymVal;

function num(ctx: Ctx, n: number): SymVal {
  return { kind: "num", t: ctx.Real.val(n) };
}

function run(fn: string, params: Record<string, unknown>, ctx = newCtx()) {
  const r = translateFunction({
    file,
    function: fn,
    params: params as never,
    ctx,
  }).exec();
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.ok(r.ret, "translated function exposes a return value");
  return { r, ret: r.ret!, ctx };
}

function constNum(v: SymVal): number | undefined {
  return v.kind === "num" ? (v.t as { c?: number }).c : undefined;
}

function constStr(v: SymVal): string | undefined {
  return v.kind === "str" ? (v.t as { c?: string }).c : undefined;
}

test("logical assignment: ||= both branches", () => {
  const ctx = newCtx();
  assert.equal(constNum(run("orAssign", { x: num(ctx, 0), y: num(ctx, 7) }, ctx).ret), 7, "falsy x assigns rhs");
  const ctx2 = newCtx();
  assert.equal(constNum(run("orAssign", { x: num(ctx2, 5), y: num(ctx2, 7) }, ctx2).ret), 5, "truthy x keeps lhs");
});

test("logical assignment: &&= both branches", () => {
  const ctx = newCtx();
  assert.equal(constNum(run("andAssign", { x: num(ctx, 5), y: num(ctx, 7) }, ctx).ret), 7, "truthy x assigns rhs");
  const ctx2 = newCtx();
  assert.equal(constNum(run("andAssign", { x: num(ctx2, 0), y: num(ctx2, 7) }, ctx2).ret), 0, "falsy x keeps lhs");
});

test("logical assignment: ??= both branches (undefined/null assign, 0 keeps)", () => {
  const ctx = newCtx();
  assert.equal(constNum(run("nullishAssign", { x: { kind: "undef" }, y: num(ctx, 7) }, ctx).ret), 7, "undefined assigns rhs");
  const ctx2 = newCtx();
  assert.equal(constNum(run("nullishAssign", { x: { kind: "null" }, y: num(ctx2, 7) }, ctx2).ret), 7, "null assigns rhs");
  const ctx3 = newCtx();
  assert.equal(constNum(run("nullishAssign", { x: num(ctx3, 5), y: num(ctx3, 7) }, ctx3).ret), 5, "defined keeps lhs");
  const ctx4 = newCtx();
  assert.equal(constNum(run("nullishAssign", { x: num(ctx4, 0), y: num(ctx4, 7) }, ctx4).ret), 0, "0 is not nullish");
});

test("logical assignment: lazy rhs (not evaluated when condition is false)", () => {
  const ctx = newCtx();
  assert.equal(constNum(run("orAssignLazy", { x: num(ctx, 5) }, ctx).ret), 0, "||= skips rhs on truthy lhs");
  const ctx2 = newCtx();
  assert.equal(constNum(run("orAssignLazy", { x: num(ctx2, 0) }, ctx2).ret), 9, "||= evaluates rhs on falsy lhs");

  const ctx3 = newCtx();
  assert.equal(constNum(run("andAssignLazy", { x: num(ctx3, 0) }, ctx3).ret), 0, "&&= skips rhs on falsy lhs");
  const ctx4 = newCtx();
  assert.equal(constNum(run("andAssignLazy", { x: num(ctx4, 5) }, ctx4).ret), 9, "&&= evaluates rhs on truthy lhs");

  const ctx5 = newCtx();
  assert.equal(constNum(run("nullishAssignLazy", { x: num(ctx5, 5) }, ctx5).ret), 0, "??= skips rhs on defined lhs");
  const ctx6 = newCtx();
  assert.equal(constNum(run("nullishAssignLazy", { x: { kind: "undef" }, y: num(ctx6, 0) }, ctx6).ret), 9, "??= evaluates rhs on nullish lhs");
});

test("logical assignment: writes back through writeLValue (property target)", () => {
  const ctx = newCtx();
  assert.equal(constNum(run("propNullishAssign", { x: { kind: "undef" }, y: num(ctx, 7) }, ctx).ret), 7, "box.a ??= 7 writes the field");
});

test("logical assignment: symbolic plain left values keep exact ite semantics", () => {
  const ctx = newCtx();
  const x = ctx.Real.const("x");
  const y = ctx.Real.const("y");
  const or = run("orAssign", { x: { kind: "num", t: x }, y: { kind: "num", t: y } }, ctx);
  assert.equal(or.ret.kind, "num");
  assert.equal((or.ret.t as { op?: string }).op, "ite", "||= result is an ite over falsiness");
  assert.equal(or.ret.t.kids[1], y, "then arm is rhs");
  assert.equal(or.ret.t.kids[2], x, "else arm is current lhs");

  const ctx2 = newCtx();
  const x2 = ctx2.Real.const("x");
  const y2 = ctx2.Real.const("y");
  const and = run("andAssign", { x: { kind: "num", t: x2 }, y: { kind: "num", t: y2 } }, ctx2);
  assert.equal(and.ret.kind, "num");
  assert.equal((and.ret.t as { op?: string }).op, "ite", "&&= result is an ite over truthiness");
  assert.equal(and.ret.t.kids[1], y2, "then arm is rhs");
  assert.equal(and.ret.t.kids[2], x2, "else arm is current lhs");

  const ctx3 = newCtx();
  const x3 = ctx3.Real.const("x");
  const y3 = ctx3.Real.const("y");
  const nullish = run("nullishAssign", { x: { kind: "num", t: x3 }, y: { kind: "num", t: y3 } }, ctx3);
  assert.equal(nullish.ret.kind, "num");
  assert.equal(nullish.ret.t, x3, "??= on a non-nullable scalar folds to the untouched lhs (rhs skipped)");
});

test("logical assignment: tagged symbolic left values stay sound (no degradation, tag respected)", () => {
  for (const fn of ["orAssign", "andAssign", "nullishAssign"]) {
    const c = newCtx();
    const uu = c.Bool.const("u");
    const tagged: SymVal = { kind: "num", t: c.Real.val(4), undefUnder: uu };
    const yy = num(c, 7);
    const out = run(fn, { x: tagged, y: yy }, c);
    assert.equal(out.ret.kind, "num", `${fn} keeps numeric kind on tagged lhs`);
    assert.equal((out.ret.t as { op?: string }).op, "ite", `${fn} branches on the symbolic tag/falsiness`);
    assert.equal(out.ret.t.kids[1].c, 7, `${fn} then arm is rhs`);
    assert.equal(out.ret.t.kids[2].c, 4, `${fn} else arm is lhs value`);
  }
  const c2 = newCtx();
  const u2 = c2.Bool.const("u");
  const tagged2: SymVal = { kind: "num", t: c2.Real.val(4), undefUnder: u2 };
  const out2 = run("nullishAssign", { x: tagged2, y: num(c2, 7) }, c2);
  assert.ok(
    (out2.ret as { undefUnder?: unknown }).undefUnder !== undefined,
    "nullish-assignment result keeps an undefUnder tag instead of silently dropping it",
  );
});

test("logical assignment: tagged string and object left values are handled", () => {
  const c = newCtx();
  const u = c.Bool.const("u");
  const s: SymVal = { kind: "str", t: c.String.val("S"), undefUnder: u };
  const d: SymVal = { kind: "str", t: c.String.val("D") };
  const out = run("nullishAssignString", { s, d }, c);
  assert.equal(out.ret.kind, "str");
  assert.equal((out.ret.t as { op?: string }).op, "ite");
  assert.equal(out.ret.t.kids[1].c, "D");
  assert.equal(out.ret.t.kids[2].c, "S");

  const c2 = newCtx();
  const n = c2.Bool.const("n");
  const o: SymVal = { kind: "obj", fields: new Map([["a", num(c2, 4)]]), nullUnder: n };
  const dd: SymVal = { kind: "obj", fields: new Map([["a", num(c2, 7)]]) };
  const out2 = run("nullishAssignObj", { o, d: dd }, c2);
  assert.equal(out2.ret.kind, "obj");
  const field = out2.ret.kind === "obj" ? out2.ret.fields.get("a") : undefined;
  assert.ok(field && field.kind === "num", "object field survives the merge");
  assert.equal((field!.t as { op?: string }).op, "ite", "field value branches on nullish tag");
});

test("logical assignment: symbolic condition with side-effecting rhs degrades without leaking effects", () => {
  const ctx = newCtx();
  const x = ctx.Real.const("x");
  const y = ctx.Real.const("y");
  for (const fn of ["orAssignImpure", "andAssignImpure"]) {
    const r = translateFunction({
      file,
      function: fn,
      params: { x: { kind: "num", t: x }, y: { kind: "num", t: y } },
      ctx,
    }).exec();
    assert.ok(r.degradations.some((d) => d.includes("logical assignment")), `${fn} must degrade on symbolic-cond side-effecting rhs`);
    assert.equal(r.ret?.kind, "num");
    assert.equal(constNum(r.ret!), 0, `${fn} rhs write must not leak into calls`);
  }

  const c2 = newCtx();
  const u = c2.Bool.const("u");
  const tagged: SymVal = { kind: "num", t: c2.Real.val(4), undefUnder: u };
  const r2 = translateFunction({
    file,
    function: "nullishAssignImpure",
    params: { x: tagged, y: num(c2, 7) },
    ctx: c2,
  }).exec();
  assert.ok(r2.degradations.some((d) => d.includes("logical assignment")), "??= must degrade on symbolic-cond side-effecting rhs");
  assert.equal(r2.ret?.kind, "num");
  assert.equal(constNum(r2.ret!), 0, "??= rhs write must not leak into calls");
});
