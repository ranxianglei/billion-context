/**
 * #10191 — loop model must keep iterating after a conditional return/throw.
 *
 * A conditional return (or throw) in iteration k exits the function only on
 * that path; the not-exited path continues into the remaining iterations and
 * merges. The translator used to stop unrolling at the first conditional
 * return/throw, so a match in a later iteration was dropped (hasFlag with
 * flag="b" over ["a","b"] folded false).
 *
 * Solver-free: translateFunction probes + a small JS evaluator over the
 * emitted term, compared against the real fixture functions.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import * as fixture from "./fixtures/verif-loop-conditional-return.js";

const file = resolve(import.meta.dirname, "fixtures/verif-loop-conditional-return.ts");

type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };

function evalTerm(t: Node, env: Record<string, string | number | boolean>): string | number | boolean {
  if (t.kids.length === 0) {
    if (t.c !== undefined) return t.c;
    if (t.op === "true") return true;
    if (t.op === "false") return false;
    if (t.op in env) return env[t.op]!;
    throw new Error(`unbound leaf ${t.op}`);
  }
  if (t.op === "ite") return evalTerm(t.kids[0]!, env) ? evalTerm(t.kids[1]!, env) : evalTerm(t.kids[2]!, env);
  if (t.op === "app1") {
    const fn = t.kids[0]!.op;
    const a = evalTerm(t.kids[1]!, env);
    if (fn === "not") return !a;
    if (fn === "to_real" || fn === "to_int") return a as number;
    throw new Error(`unsupported app1 ${fn}`);
  }
  if (t.op === "app2") {
    const fn = t.kids[0]!.op;
    const args = t.kids.slice(1).map((k) => evalTerm(k, env));
    switch (fn) {
      case "=": return args[0] === args[1];
      case "and": return args.every((v) => v === true);
      case "or": return args.some((v) => v === true);
      case ">=": return (args[0] as number) >= (args[1] as number);
      case ">": return (args[0] as number) > (args[1] as number);
      case "<=": return (args[0] as number) <= (args[1] as number);
      case "<": return (args[0] as number) < (args[1] as number);
      case "+": return (args[0] as number) + (args[1] as number);
      case "-": return (args[0] as number) - (args[1] as number);
      case "*": return (args[0] as number) * (args[1] as number);
      default: throw new Error(`unsupported app2 ${fn}`);
    }
  }
  throw new Error(`unsupported op ${t.op}`);
}

type Params = (ctx: ReturnType<typeof newCtx>) => Record<string, SymVal>;

const symArrParams: Params = (ctx) => ({
  arr: {
    kind: "arr",
    elems: [
      { kind: "str", t: ctx.String.const("s0") },
      { kind: "str", t: ctx.String.const("s1") },
      { kind: "str", t: ctx.String.const("s2") },
    ],
    len: ctx.Real.val(3),
  },
  flag: { kind: "str", t: ctx.String.const("f") },
});

function probe(fn: string, params: Params) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  assert.deepEqual(r.degradations, [], `no degradations expected for ${fn} (got: ${r.degradations.join("; ")})`);
  return r;
}

const ENVS: Record<string, string>[] = [
  { s0: "a", s1: "b", s2: "c", f: "a" }, // match in first iteration
  { s0: "a", s1: "b", s2: "c", f: "b" }, // match in LATER iteration (issue repro)
  { s0: "a", s1: "b", s2: "c", f: "c" }, // match in last iteration
  { s0: "a", s1: "b", s2: "c", f: "z" }, // no match
];

test("verif #10191: for-of conditional return matches later iterations", () => {
  const r = probe("hasFlagForOf", symArrParams);
  assert.equal(r.ret?.kind, "bool");
  const t = (r.ret as { kind: "bool"; t: Node }).t;
  for (const env of ENVS) {
    const expected = fixture.hasFlagForOf([env.s0!, env.s1!, env.s2!], env.f!);
    assert.equal(evalTerm(t, env), expected, `for-of hasFlag(${env.s0},${env.s1},${env.s2}; flag=${env.f})`);
  }
});

test("verif #10191: for conditional return matches later iterations", () => {
  const r = probe("hasFlagFor", symArrParams);
  assert.equal(r.ret?.kind, "bool");
  const t = (r.ret as { kind: "bool"; t: Node }).t;
  for (const env of ENVS) {
    const expected = fixture.hasFlagFor([env.s0!, env.s1!, env.s2!], env.f!);
    assert.equal(evalTerm(t, env), expected, `for hasFlag(${env.s0},${env.s1},${env.s2}; flag=${env.f})`);
  }
});

test("verif #10191: while conditional return matches later iterations", () => {
  const r = probe("hasFlagWhile", symArrParams);
  assert.equal(r.ret?.kind, "bool");
  const t = (r.ret as { kind: "bool"; t: Node }).t;
  for (const env of ENVS) {
    const expected = fixture.hasFlagWhile([env.s0!, env.s1!, env.s2!], env.f!);
    assert.equal(evalTerm(t, env), expected, `while hasFlag(${env.s0},${env.s1},${env.s2}; flag=${env.f})`);
  }
});

test("verif #10191: literal array conditional return matches later elements", () => {
  const r = probe("hasFlagLiteral", (ctx) => ({ flag: { kind: "str", t: ctx.String.const("f") } }));
  assert.equal(r.ret?.kind, "bool");
  const t = (r.ret as { kind: "bool"; t: Node }).t;
  for (const f of ["a", "b", "c", "z"]) {
    const expected = fixture.hasFlagLiteral(f);
    assert.equal(evalTerm(t, { f }), expected, `hasFlagLiteral(flag=${f})`);
  }
});

test("verif #10191: for-of conditional throw keeps scanning later iterations", () => {
  const r = probe("throwOnFlagForOf", symArrParams);
  assert.ok(r.thrown && r.thrown.kind === "bool", "throw condition is modeled");
  const t = r.thrown.t as Node;
  for (const env of ENVS) {
    let jsThrew = false;
    try {
      fixture.throwOnFlagForOf([env.s0!, env.s1!, env.s2!], env.f!);
    } catch {
      jsThrew = true;
    }
    assert.equal(evalTerm(t, env), jsThrew, `for-of throwOnFlag(${env.s0},${env.s1},${env.s2}; flag=${env.f})`);
  }
});

test("verif #10191: for conditional throw keeps scanning later iterations", () => {
  const r = probe("throwOnFlagFor", symArrParams);
  assert.ok(r.thrown && r.thrown.kind === "bool", "throw condition is modeled");
  const t = r.thrown.t as Node;
  for (const env of ENVS) {
    let jsThrew = false;
    try {
      fixture.throwOnFlagFor([env.s0!, env.s1!, env.s2!], env.f!);
    } catch {
      jsThrew = true;
    }
    assert.equal(evalTerm(t, env), jsThrew, `for throwOnFlag(${env.s0},${env.s1},${env.s2}; flag=${env.f})`);
  }
});
