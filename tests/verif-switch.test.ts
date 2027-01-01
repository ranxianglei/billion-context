/**
 * #10073 — verif translator switch JS semantics.
 *
 * The old translation was a source-order if-chain, so a `default` clause placed
 * before `case` was entered unconditionally; fallthrough was degraded instead
 * of executed. JS semantics: evaluate the discriminant once, evaluate case
 * expressions in source order until a match, start at the matching case (or
 * default only when no case matches), then fall through clauses until
 * break/return/throw/continue.
 *
 * Solver-free: translateFunction probes, constant-term inspection and a small
 * term evaluator for symbolic discriminants.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-switch.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };

function probe(fn: string, params: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, degradations };
}

function probeConst(fn: string, params: Record<string, number> = {}): number {
  const { r, degradations } = probe(fn, (ctx) => {
    const out: Record<string, SymVal> = {};
    for (const [k, v] of Object.entries(params)) out[k] = { kind: "num", t: ctx.Real.val(v) };
    return out;
  });
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a numeric term`);
  const t = (r.ret as { kind: "num"; t: Node }).t;
  assert.equal(typeof t.c, "number", `${fn} folds to a numeric constant`);
  return t.c as number;
}

function probeSymbolic(fn: string, names: string[]): Node {
  const { r, degradations } = probe(fn, (ctx) => {
    const out: Record<string, SymVal> = {};
    for (const name of names) out[name] = { kind: "num", t: ctx.Real.const(name) };
    return out;
  });
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a numeric term`);
  return (r.ret as { kind: "num"; t: Node }).t;
}

function evalNum(t: Node, env: Record<string, number>): number {
  if (t.kids.length === 0) {
    if (typeof t.c === "number") return t.c;
    if (t.op in env) return env[t.op]!;
    throw new Error(`unexpected leaf term: ${t.op}`);
  }
  if (t.op === "ite") return evalBool(t.kids[0]!, env) ? evalNum(t.kids[1]!, env) : evalNum(t.kids[2]!, env);
  const fn = t.kids[0]!.op;
  const num = (i: number) => evalNum(t.kids[i]!, env);
  if (fn === "+") return num(1) + num(2);
  if (fn === "-") return num(1) - num(2);
  throw new Error(`unexpected numeric application: ${fn}`);
}

function evalBool(t: Node, env: Record<string, number>): boolean {
  if (t.kids.length === 0 && typeof t.c === "boolean") return t.c;
  if (t.op === "ite") return evalBool(t.kids[0]!, env) ? evalBool(t.kids[1]!, env) : evalBool(t.kids[2]!, env);
  const fn = t.kids[0]!.op;
  const num = (i: number) => evalNum(t.kids[i]!, env);
  if (fn === "and") return evalBool(t.kids[1]!, env) && evalBool(t.kids[2]!, env);
  if (fn === "or") return evalBool(t.kids[1]!, env) || evalBool(t.kids[2]!, env);
  if (fn === "not") return !evalBool(t.kids[1]!, env);
  if (fn === "=") return num(1) === num(2);
  throw new Error(`unexpected boolean application: ${fn}`);
}

test("verif #10073: default before case still selects the matching case", () => {
  assert.equal(probeConst("defaultFirst", { x: 1 }), 1, "x=1 matches case 1, not the earlier default");
  assert.equal(probeConst("defaultFirst", { x: 2 }), 9, "no case matches -> default runs");
});

test("verif #10073: default after case remains the no-match arm", () => {
  assert.equal(probeConst("defaultLast", { x: 1 }), 1);
  assert.equal(probeConst("defaultLast", { x: 2 }), 9);
});

test("verif #10073: symbolic discriminant picks case vs default independent of default position", () => {
  for (const fn of ["defaultFirst", "defaultLast"]) {
    const t = probeSymbolic(fn, ["x"]);
    assert.equal(typeof t.c, "undefined", `${fn}: symbolic discriminant stays symbolic`);
    for (const x of [0, 1, 2, 9]) {
      assert.equal(evalNum(t, { x }), x === 1 ? 1 : 9, `${fn} at x=${x}`);
    }
  }
});

test("verif #10073: fallthrough runs subsequent clause bodies in source order", () => {
  assert.equal(probeConst("fallthrough", { x: 1 }), 2, "case 1 falls into case 2");
  assert.equal(probeConst("fallthrough", { x: 2 }), 2);
  assert.equal(probeConst("fallthrough", { x: 3 }), 9);
  const t = probeSymbolic("fallthrough", ["x"]);
  for (const x of [0, 1, 2, 3]) {
    assert.equal(evalNum(t, { x }), x === 1 || x === 2 ? 2 : 9, `fallthrough at x=${x}`);
  }
});

test("verif #10073: grouped empty case labels share one body", () => {
  assert.equal(probeConst("groupedCases", { x: 1 }), 5);
  assert.equal(probeConst("groupedCases", { x: 2 }), 5);
  assert.equal(probeConst("groupedCases", { x: 3 }), 9);
});

test("verif #10073: default-first switch falls through in source order when not broken", () => {
  assert.equal(probeConst("defaultFirstFallthrough", { x: 1 }), 11, "case 1 falls into case 2");
  assert.equal(probeConst("defaultFirstFallthrough", { x: 2 }), 10);
  assert.equal(probeConst("defaultFirstFallthrough", { x: 3 }), 8, "default breaks before later cases");
});

test("verif #10073: default clause falls through into a later case clause", () => {
  assert.equal(probeConst("defaultFallsThrough", { x: 1 }), 1, "case 1 breaks before default");
  assert.equal(probeConst("defaultFallsThrough", { x: 2 }), 1);
  assert.equal(probeConst("defaultFallsThrough", { x: 3 }), 9, "default falls into case 2");
});

test("verif #10073: switch return exits the function from the entered clause", () => {
  assert.equal(probeConst("switchReturn", { x: 1 }), 1);
  assert.equal(probeConst("switchReturn", { x: 2 }), 9);
  const t = probeSymbolic("switchReturn", ["x"]);
  for (const x of [0, 1, 2]) {
    assert.equal(evalNum(t, { x }), x === 1 ? 1 : 9, `switchReturn at x=${x}`);
  }
});

test("verif #10073: conditional break stops fallthrough only on the break path", () => {
  assert.equal(probeConst("conditionalBreak", { x: 1, y: 1 }), 1);
  assert.equal(probeConst("conditionalBreak", { x: 1, y: 2 }), 2);
  assert.equal(probeConst("conditionalBreak", { x: 2, y: 1 }), 9);
});

test("verif #10073: switch without default leaves state untouched on no match", () => {
  assert.equal(probeConst("noDefaultNoMatch", { x: 1 }), 1);
  assert.equal(probeConst("noDefaultNoMatch", { x: 2 }), 4);
});

test("verif #10073: case expressions are evaluated in source order until the first match", () => {
  assert.equal(probeConst("caseSideEffectOrder", { x: 1 }), 0, "second case expression is not evaluated after case 1 matches");
  assert.equal(probeConst("caseSideEffectOrder", { x: 2 }), 5, "second case expression runs when case 1 misses");
  const t = probeSymbolic("caseSideEffectOrder", ["x"]);
  for (const x of [0, 1, 2, 5]) {
    assert.equal(evalNum(t, { x }), x === 1 ? 0 : 5, `caseSideEffectOrder at x=${x}`);
  }
});

test("verif #10073: case expressions after default are still evaluated during matching", () => {
  assert.equal(probeConst("defaultFirstCaseSideEffect", { x: 5 }), 7, "matching case body runs, not default");
  assert.equal(probeConst("defaultFirstCaseSideEffect", { x: 2 }), 1, "miss enters default after evaluating the case expression");
  const t = probeSymbolic("defaultFirstCaseSideEffect", ["x"]);
  for (const x of [0, 2, 5]) {
    assert.equal(evalNum(t, { x }), x === 5 ? 7 : 1, `defaultFirstCaseSideEffect at x=${x}`);
  }
});

test("verif #10073: case expressions after a matched case are not evaluated", () => {
  const { r, degradations } = probe("skipsLaterCaseExpression");
  assert.deepEqual(degradations, [], `later case expression must stay unevaluated (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num");
  assert.equal((r.ret as { kind: "num"; t: Node }).t.c, 1);
});

test("verif #10073: uncomparable case expression degrades loudly instead of folding a wrong constant", () => {
  const { r, degradations } = probe("degradedCaseComparison", (ctx) => ({ x: { kind: "num", t: ctx.Real.val(1) } }));
  assert.ok(
    degradations.some((d) => d.includes("case comparison degraded")),
    `expected a case-comparison degradation (got: ${degradations.join("; ") || "none"})`,
  );
  assert.ok(r.ret && r.ret.kind === "num");
  assert.equal((r.ret as { kind: "num"; t: Node }).t.c, undefined, "degraded comparison must not silently fold to a constant");
});
