/**
 * #10070 — verif translator Number.isFinite / Number.isInteger semantics.
 *
 * Both predicates are typeof checks (no ToNumber coercion), so a provably
 * non-number argument folds false. The old translation folded EVERY non-num
 * SymVal to constant false — including `{ kind: "any" }` (unknown/degraded),
 * so `Number.isFinite(Number(s))` with a symbolic string `s` folded to false
 * although the real call is true for s="12". Unknown arguments must now
 * degrade loudly (opaque value), never produce a silent constant; numbers
 * become value-dependent predicates (is_int / ¬undefUnder / ¬nullUnder).
 *
 * Solver-free: translateFunction probes, constant-term inspection, and a
 * small JS evaluator over the emitted terms for symbolic cases.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-number-is.ts");

type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };
type ParamFactory = (ctx: ReturnType<typeof newCtx>) => Record<string, SymVal>;

function probeRaw(fn: string, makeParams: ParamFactory = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, degradations };
}

function probe(fn: string, makeParams: ParamFactory = () => ({})) {
  const { r, degradations } = probeRaw(fn, makeParams);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret, `${fn} returns a value`);
  return r;
}

function constBool(fn: string, makeParams: ParamFactory = () => ({})): boolean {
  const r = probe(fn, makeParams);
  assert.equal(r.ret!.kind, "bool", `${fn} returns a bool term`);
  const t = (r.ret as { kind: "bool"; t: Node }).t;
  assert.equal(typeof t.c, "boolean", `${fn} folds to a constant bool (got term op ${t.op})`);
  return t.c as boolean;
}

function boolTerm(fn: string, makeParams: ParamFactory): Node {
  const r = probe(fn, makeParams);
  assert.equal(r.ret!.kind, "bool", `${fn} returns a bool term`);
  return (r.ret as { kind: "bool"; t: Node }).t;
}

const symStr: ParamFactory = (ctx) => ({ s: { kind: "str", t: ctx.String.const("s") } });
const symNum: ParamFactory = (ctx) => ({ x: { kind: "num", t: ctx.Real.const("x") } });
const symCond: ParamFactory = (ctx) => ({ cond: { kind: "bool", t: ctx.Bool.const("cond") } });

// Tiny evaluator over emitted term nodes: bool vars, not/and/or, is_int over
// numeric vars, and constant leaves.
type Env = { bools: Record<string, boolean>; nums: Record<string, number> };

function appName(t: Node): string {
  return t.kids.length > 0 ? t.kids[0]!.op : t.op;
}

function evalBool(t: Node, env: Env): boolean {
  if (t.kids.length === 0 && typeof t.c === "boolean") return t.c;
  if (t.kids.length === 0 && t.op in env.bools) return env.bools[t.op]!;
  const fn = appName(t);
  const bool = (i: number) => evalBool(t.kids[i]!, env);
  if (fn === "not") return !bool(1);
  if (fn === "and") return bool(1) && bool(2);
  if (fn === "or") return bool(1) || bool(2);
  if (fn === "is_int") return Number.isInteger(evalNum(t.kids[1]!, env));
  throw new Error(`unexpected boolean leaf/application: ${fn} (op ${t.op})`);
}

function evalNum(t: Node, env: Env): number {
  if (t.kids.length === 0 && typeof t.c === "number") return t.c;
  if (t.kids.length === 0 && t.op in env.nums) return env.nums[t.op]!;
  throw new Error(`unexpected numeric leaf/application: ${t.op}`);
}

test("verif #10070: constant arguments fold exactly", () => {
  assert.equal(constBool("finiteConstInt"), true);
  assert.equal(constBool("finiteConstFraction"), true);
  assert.equal(constBool("integerConstInt"), true);
  assert.equal(constBool("integerConstFraction"), false);
});

test("verif #10070: definitely non-number arguments stay constant false (no coercion)", () => {
  assert.equal(constBool("finiteStringConst"), false);
  assert.equal(constBool("integerStringConst"), false);
  assert.equal(constBool("finiteNull"), false);
  assert.equal(constBool("finiteUndefined"), false);
  assert.equal(constBool("integerBool"), false);
  assert.equal(constBool("finiteSymbolicString", symStr), false);
  assert.equal(constBool("integerSymbolicString", symStr), false);
});

test("verif #10070: symbolic number arguments are value-dependent, never a wrong constant", () => {
  assert.equal(constBool("finiteSymbolicNumber", symNum), true);
  const intT = boolTerm("integerSymbolicNumber", symNum);
  assert.notEqual(typeof intT.c, "boolean", "symbolic Number.isInteger must not fold to a constant");
  assert.equal(evalBool(intT, { bools: {}, nums: { x: 4 } }), true);
  assert.equal(evalBool(intT, { bools: {}, nums: { x: 4.5 } }), false);
});

test("verif #10070: Number.isFinite(Number(s)) with symbolic string degrades loudly (no silent false)", () => {
  for (const fn of ["finiteNumberFromSymbolicString", "integerNumberFromSymbolicString"]) {
    const { r, degradations } = probeRaw(fn, symStr);
    assert.ok(
      degradations.some((d) => d.includes("Number.isFinite on degraded value") || d.includes("Number.isInteger on degraded value")),
      `${fn}: expected a loud Number.is* degradation (got: ${degradations.join("; ") || "none"})`,
    );
    assert.equal(r.ret?.kind, "any", `${fn}: degraded predicate yields an opaque value, not constant false`);
  }
});

test("verif #10070: maybe-nullish numeric values consult their undefUnder/nullUnder tag", () => {
  const fin = boolTerm("finiteMaybeUndef", symCond);
  assert.equal(evalBool(fin, { bools: { cond: true }, nums: {} }), true);
  assert.equal(evalBool(fin, { bools: { cond: false }, nums: {} }), false);

  const intNull = boolTerm("integerMaybeNull", symCond);
  assert.equal(evalBool(intNull, { bools: { cond: true }, nums: {} }), true);
  assert.equal(evalBool(intNull, { bools: { cond: false }, nums: {} }), false);
});
