/**
 * #10193 — conditional return must stop the following throw on the returned
 * path. `if (c) return 1; throw new Error()` previously folded thrown=true
 * unconditionally; the throw now belongs to the not-returned path only.
 *
 * Solver-free: translateFunction probes and term evaluation under both
 * truth values of the symbolic condition.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-post-return-throw.ts");

type Ctx = ReturnType<typeof newCtx>;
type Term = { op: string; c?: number | string | boolean; kids: readonly Term[] };
type Env = Record<string, boolean | number | string>;

function probe(fn: string, names: string[] = []) {
  const ctx = newCtx();
  const params: Record<string, SymVal> = {};
  for (const n of names) params[n] = { kind: "bool", t: ctx.Bool.const(n) };
  const r = translateFunction({ file, function: fn, params, ctx }).exec();
  return { ctx, r };
}

function evalTerm(t: Term, env: Env): boolean | number | string {
  if (t.c !== undefined && t.kids.length === 0) return t.c;
  if (t.kids.length === 0) {
    if (t.op in env) return env[t.op]!;
    throw new Error(`unbound symbolic leaf: ${t.op}`);
  }
  if (t.op === "ite") {
    return evalTerm(t.kids[0]!, env) === true ? evalTerm(t.kids[1]!, env) : evalTerm(t.kids[2]!, env);
  }
  if (t.op === "app1" || t.op === "app2") {
    const fn = t.kids[0]!.op;
    const a = t.kids[1]!;
    const b = t.kids[2];
    if (b === undefined) {
      switch (fn) {
        case "not": return evalTerm(a, env) !== true;
        case "-": return -Number(evalTerm(a, env));
        case "to_real": return Number(evalTerm(a, env));
        case "to_int": return Math.trunc(Number(evalTerm(a, env)));
        case "is_int": return Number.isInteger(Number(evalTerm(a, env)));
        default: throw new Error(`unsupported unary term op in test evaluator: ${fn}`);
      }
    }
    const av = evalTerm(a, env);
    const bv = evalTerm(b, env);
    switch (fn) {
      case "and": return av === true && bv === true;
      case "or": return av === true || bv === true;
      case "=>": return av !== true || bv === true;
      case "=": return av === bv;
      case "distinct": return av !== bv;
      case "+": return Number(av) + Number(bv);
      case "-": return Number(av) - Number(bv);
      case "*": return Number(av) * Number(bv);
      case "str.++": return String(av) + String(bv);
      default: throw new Error(`unsupported binary term op in test evaluator: ${fn}`);
    }
  }
  throw new Error(`unsupported term op in test evaluator: ${t.op}`);
}

function termOf(v: SymVal | null | undefined): Term {
  assert.ok(v && "t" in v, `expected a scalar term value, got ${v ? v.kind : "null"}`);
  return (v as { t: Term }).t;
}

function valueOf(v: SymVal | null | undefined, env: Env): boolean | number | string {
  return evalTerm(termOf(v), env);
}

function thrownOf(v: SymVal | null, env: Env): boolean {
  if (v === null) return false;
  return evalTerm(termOf(v), env) === true;
}

test("verif #10193: conditional return guards the following throw", () => {
  const { r } = probe("conditionalReturnThenThrow", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), 1, "c=true returns 1");
  assert.equal(thrownOf(r.thrown, { c: true }), false, "c=true does not throw");
  assert.equal(thrownOf(r.thrown, { c: false }), true, "c=false reaches the throw");
});

test("verif #10193: chained conditional returns guard the following throw", () => {
  const { r } = probe("twoConditionalReturnsThenThrow", ["c", "d"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true, d: false }), 1, "c=true returns 1");
  assert.equal(valueOf(r.ret, { c: false, d: true }), 2, "c=false, d=true returns 2");
  assert.equal(thrownOf(r.thrown, { c: true, d: true }), false, "c=true does not throw");
  assert.equal(thrownOf(r.thrown, { c: false, d: true }), false, "d=true does not throw");
  assert.equal(thrownOf(r.thrown, { c: false, d: false }), true, "neither condition reaches the throw");
});

test("verif #10193: side effect before throw only runs on the not-returned path", () => {
  const { r } = probe("conditionalReturnSideEffectThenThrow", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), 1, "c=true returns 1");
  assert.equal(thrownOf(r.thrown, { c: true }), false, "c=true does not throw");
  assert.equal(thrownOf(r.thrown, { c: false }), true, "c=false reaches the throw");
});

test("verif #10193: conditional return then unconditional return makes the throw unreachable", () => {
  const { r } = probe("conditionalReturnThenReturnThenThrow", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), 1, "c=true returns 1");
  assert.equal(valueOf(r.ret, { c: false }), 2, "c=false returns 2");
  assert.equal(thrownOf(r.thrown, { c: true }), false, "c=true does not throw");
  assert.equal(thrownOf(r.thrown, { c: false }), false, "c=false does not throw");
});

test("verif #10193: unconditional return then throw stays unreachable", () => {
  const { r } = probe("unconditionalReturnThenThrow");
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, {}), 3, "returns 3");
  assert.equal(thrownOf(r.thrown, {}), false, "throw is unreachable");
});

test("verif #10193: if/else returning on both arms makes the throw unreachable", () => {
  const { r } = probe("ifElseBothReturnThenThrow", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), 1, "c=true returns 1");
  assert.equal(valueOf(r.ret, { c: false }), 2, "c=false returns 2");
  assert.equal(thrownOf(r.thrown, { c: true }), false, "c=true does not throw");
  assert.equal(thrownOf(r.thrown, { c: false }), false, "c=false does not throw");
});

test("verif #10193: conditional return in a block guards the following throw", () => {
  const { r } = probe("blockConditionalReturnThenThrow", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), 4, "c=true returns 4");
  assert.equal(thrownOf(r.thrown, { c: true }), false, "c=true does not throw");
  assert.equal(thrownOf(r.thrown, { c: false }), true, "c=false reaches the throw");
});

test("verif #10193: conditional return in a loop guards the following throw", () => {
  const { r } = probe("loopConditionalReturnThenThrow", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), 7, "c=true returns 7");
  assert.equal(thrownOf(r.thrown, { c: true }), false, "c=true does not throw");
  assert.equal(thrownOf(r.thrown, { c: false }), true, "c=false reaches the throw");
});
