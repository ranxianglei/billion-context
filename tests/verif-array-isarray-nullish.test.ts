/**
 * #10196 — verif Array.isArray ignored conditional null/undefined absence
 * tags (nullUnder/undefUnder): an arr-shaped value merged with a null or
 * undefined arm folded Array.isArray to constant true, while real JS returns
 * false on the absence arm. The handler must AND the arr result with each
 * absence tag's negation and degrade loudly for unreadable tags.
 *
 * Solver-free: translateFunction probes over emitted terms + real JS oracle
 * from the fixture.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import {
  constArray,
  constArrayLiteral,
  constObject,
  constNull,
  constUndefined,
  constString,
  maybeNullParam,
  maybeUndefParam,
  maybeBothParam,
  branchMaybeNull,
  branchMaybeUndef,
  ternaryNull,
  ternaryUndef,
  ternaryInlineNull,
  ternaryInlineUndef,
} from "./fixtures/verif-array-isarray-nullish.js";

const file = resolve(import.meta.dirname, "fixtures/verif-array-isarray-nullish.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };

function probeRaw(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { ctx, r, degradations };
}

function boolTerm(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})): Node {
  const { r, degradations } = probeRaw(fn, makeParams);
  assert.deepEqual(degradations, [], `${fn}: no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(r.ret, `${fn}: returns a value`);
  assert.equal(r.ret!.kind, "bool", `${fn}: returns a bool term`);
  return (r.ret as { kind: "bool"; t: Node }).t;
}

function boolConstOf(fn: string, makeParams?: (ctx: Ctx) => Record<string, SymVal>): boolean {
  const t = boolTerm(fn, makeParams);
  assert.equal(typeof t.c, "boolean", `${fn}: expected a constant bool (got ${String(t)})`);
  return t.c as boolean;
}

function evalBool(t: Node, env: Record<string, boolean> = {}): boolean {
  if (t.kids.length === 0 && typeof t.c === "boolean") return t.c;
  if (t.kids.length === 0 && t.op in env) return env[t.op]!;
  const fn = t.kids.length > 0 ? t.kids[0]!.op : t.op;
  const arg = (i: number) => evalBool(t.kids[i]!, env);
  if (fn === "not") return !arg(1);
  if (fn === "and") return arg(1) && arg(2);
  if (fn === "or") return arg(1) || arg(2);
  throw new Error(`unexpected boolean term: ${String(t)}`);
}

function arrWith(ctx: Ctx, tags: Record<string, unknown>): SymVal {
  return { kind: "arr", elems: [], len: ctx.Real.val(0), ...tags } as unknown as SymVal;
}

const cParam = (v: boolean) => (ctx: Ctx) => ({ c: { kind: "bool" as const, t: ctx.Bool.val(v) } });
const symC = (ctx: Ctx) => ({ c: { kind: "bool" as const, t: ctx.Bool.const("c") } });

test("verif #10196: constant arrays fold true, non-arrays fold false (JS oracle)", () => {
  assert.equal(constArray(), true);
  assert.equal(constArrayLiteral(), true);
  assert.equal(constObject(), false);
  assert.equal(constNull(), false);
  assert.equal(constUndefined(), false);
  assert.equal(constString(), false);

  assert.equal(boolConstOf("constArray"), true);
  assert.equal(boolConstOf("constArrayLiteral"), true);
  assert.equal(boolConstOf("constObject"), false);
  assert.equal(boolConstOf("constNull"), false);
  assert.equal(boolConstOf("constUndefined"), false);
  assert.equal(boolConstOf("constString"), false);
});

test("verif #10196: null/undefined absence tags gate the arr result", () => {
  const withTag = (key: string, v: boolean | "sym") => (ctx: Ctx) => ({
    a: arrWith(ctx, { [key]: v === "sym" ? ctx.Bool.const(key === "nullUnder" ? "n" : "u") : ctx.Bool.val(v) }),
  });

  assert.equal(boolConstOf("maybeNullParam", withTag("nullUnder", false)), true, "nullUnder=false is definitely an array");
  assert.equal(boolConstOf("maybeNullParam", withTag("nullUnder", true)), false, "nullUnder=true is null on this path");
  const nullSym = boolTerm("maybeNullParam", withTag("nullUnder", "sym"));
  assert.notEqual(typeof nullSym.c, "boolean", "symbolic nullUnder must not fold to a constant");
  assert.equal(evalBool(nullSym, { n: false }), true);
  assert.equal(evalBool(nullSym, { n: true }), false);

  assert.equal(boolConstOf("maybeUndefParam", withTag("undefUnder", false)), true, "undefUnder=false is definitely an array");
  assert.equal(boolConstOf("maybeUndefParam", withTag("undefUnder", true)), false, "undefUnder=true is undefined on this path");
  const undefSym = boolTerm("maybeUndefParam", withTag("undefUnder", "sym"));
  assert.notEqual(typeof undefSym.c, "boolean", "symbolic undefUnder must not fold to a constant");
  assert.equal(evalBool(undefSym, { u: false }), true);
  assert.equal(evalBool(undefSym, { u: true }), false);
});

test("verif #10196: both absence tags are AND-combined", () => {
  const both = (n: boolean | "sym", u: boolean | "sym") => (ctx: Ctx) => ({
    a: arrWith(ctx, {
      nullUnder: n === "sym" ? ctx.Bool.const("n") : ctx.Bool.val(n),
      undefUnder: u === "sym" ? ctx.Bool.const("u") : ctx.Bool.val(u),
    }),
  });

  assert.equal(boolConstOf("maybeBothParam", both(false, false)), true);
  assert.equal(boolConstOf("maybeBothParam", both(true, false)), false);
  assert.equal(boolConstOf("maybeBothParam", both(false, true)), false);
  assert.equal(boolConstOf("maybeBothParam", both(true, true)), false);

  const sym = boolTerm("maybeBothParam", both("sym", "sym"));
  assert.notEqual(typeof sym.c, "boolean", "both symbolic tags must not fold to a constant");
  assert.equal(evalBool(sym, { n: false, u: false }), true);
  assert.equal(evalBool(sym, { n: true, u: false }), false);
  assert.equal(evalBool(sym, { n: false, u: true }), false);
  assert.equal(evalBool(sym, { n: true, u: true }), false);
});

test("verif #10196: conditional branch merge with symbolic condition no longer folds true", () => {
  assert.equal(branchMaybeNull(true), true);
  assert.equal(branchMaybeNull(false), false);
  assert.equal(branchMaybeUndef(true), true);
  assert.equal(branchMaybeUndef(false), false);

  assert.equal(boolConstOf("branchMaybeNull", cParam(true)), true);
  assert.equal(boolConstOf("branchMaybeNull", cParam(false)), false);
  assert.equal(boolConstOf("branchMaybeUndef", cParam(true)), true);
  assert.equal(boolConstOf("branchMaybeUndef", cParam(false)), false);

  for (const fn of ["branchMaybeNull", "branchMaybeUndef"] as const) {
    const t = boolTerm(fn, symC);
    assert.notEqual(typeof t.c, "boolean", `${fn}: symbolic c must yield a guard bool, not a constant`);
    assert.equal(evalBool(t, { c: true }), true, `${fn}: c=true is an array`);
    assert.equal(evalBool(t, { c: false }), false, `${fn}: c=false is nullish`);
  }
});

test("verif #10196: ternary null/undefined arms match JS on both c branches", () => {
  assert.equal(ternaryNull(true), true);
  assert.equal(ternaryNull(false), false);
  assert.equal(ternaryUndef(true), true);
  assert.equal(ternaryUndef(false), false);
  assert.equal(ternaryInlineNull(true), true);
  assert.equal(ternaryInlineNull(false), false);
  assert.equal(ternaryInlineUndef(true), true);
  assert.equal(ternaryInlineUndef(false), false);

  assert.equal(boolConstOf("ternaryNull", cParam(true)), true);
  assert.equal(boolConstOf("ternaryNull", cParam(false)), false);
  assert.equal(boolConstOf("ternaryUndef", cParam(true)), true);
  assert.equal(boolConstOf("ternaryUndef", cParam(false)), false);
  assert.equal(boolConstOf("ternaryInlineNull", cParam(true)), true);
  assert.equal(boolConstOf("ternaryInlineNull", cParam(false)), false);
  assert.equal(boolConstOf("ternaryInlineUndef", cParam(true)), true);
  assert.equal(boolConstOf("ternaryInlineUndef", cParam(false)), false);

  for (const fn of ["ternaryNull", "ternaryUndef", "ternaryInlineNull", "ternaryInlineUndef"] as const) {
    const t = boolTerm(fn, symC);
    assert.notEqual(typeof t.c, "boolean", `${fn}: symbolic c must yield a guard bool, not a constant`);
    assert.equal(evalBool(t, { c: true }), true, `${fn}: c=true is an array`);
    assert.equal(evalBool(t, { c: false }), false, `${fn}: c=false is nullish`);
  }
});

test("verif #10196: unreadable absence tags degrade loudly instead of folding true", () => {
  const cases: Array<Record<string, unknown>> = [
    { nullUnder: true },
    { undefUnder: "bad" },
    { nullUnder: { c: true } },
  ];
  for (const tags of cases) {
    const { r, degradations } = probeRaw("maybeNullParam", (ctx) => ({ a: arrWith(ctx, tags) }));
    assert.ok(
      degradations.some((d) => d.includes("Array.isArray unreadable absence tag")),
      `expected unreadable-tag degradation for ${JSON.stringify(tags)} (got: ${degradations.join("; ") || "none"})`,
    );
    assert.equal(r.ret?.kind, "any", "unreadable tag yields an opaque value, not constant true");
  }
});

test("verif #10196: degraded any argument still degrades loudly", () => {
  const { r, degradations } = probeRaw("maybeNullParam", () => ({ a: { kind: "any" } }));
  assert.ok(
    degradations.some((d) => d.includes("Array.isArray on degraded value")),
    `expected degraded-value degradation (got: ${degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "any", "degraded argument yields an opaque value");
});
