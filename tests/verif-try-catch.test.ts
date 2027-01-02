/**
 * #10109 — verif translator try/catch conditional throw merge.
 *
 * A `throw` guarded by a symbolic condition must only take the catch arm
 * under that condition: try-completion values and catch values merge with
 * ite over the thrown bool (previously the catch body ran unconditionally
 * and the catch frame overwrote the try frame, folding `let x="ok";
 * try { if (c) throw 1; x="fine" } catch { x="err" } return x` to "err").
 * Unconditional throws still take the catch arm, a try that cannot throw
 * keeps the catch dead, an uncaught throw stays propagated, and the finally
 * block runs on the merged state.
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

const file = resolve(import.meta.dirname, "fixtures/verif-try-catch.ts");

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

test("verif #10109: conditional throw string merges catch/try-completion with ite", () => {
  const { r } = probe("conditionalThrowString", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), "err", "c=true takes the catch arm");
  assert.equal(valueOf(r.ret, { c: false }), "fine", "c=false keeps the try-completion value");
});

test("verif #10109: conditional throw number merges catch/try-completion with ite", () => {
  const { r } = probe("conditionalThrowNumber", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), 4, "c=true takes the catch arm");
  assert.equal(valueOf(r.ret, { c: false }), 3, "c=false keeps the try-completion value");
});

test("verif #10109: try without a possible throw keeps the catch dead", () => {
  const { r } = probe("noThrowTry");
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(termOf(r.ret).c, "fine", "catch never runs, x folds to the try value");
});

test("verif #10109: unconditional throw still takes the catch arm", () => {
  const { r } = probe("unconditionalThrow");
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(termOf(r.ret).c, "err", "always-throwing try runs catch unconditionally");
});

test("verif #10109: catch-only write is guarded by the thrown condition", () => {
  const { r } = probe("catchOnlyWrite", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), 1, "catch write applies under the thrown condition");
  assert.equal(valueOf(r.ret, { c: false }), 0, "catch write does not leak onto the not-thrown path");
});

test("verif #10109: catch reads the pre-throw value, not a post-throw write", () => {
  const { r } = probe("catchReadsPreThrowValue", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), "ok", "statements after the throw belong to the not-thrown path");
  assert.equal(valueOf(r.ret, { c: false }), "", "catch never ran on the not-thrown path");
});

test("verif #10109: nested try merges both throw conditions", () => {
  const { r } = probe("nestedTry", ["c", "d"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: false, d: false }), "b");
  assert.equal(valueOf(r.ret, { c: false, d: true }), "b", "inner catch dead when inner try did not throw");
  assert.equal(valueOf(r.ret, { c: true, d: false }), "c");
  assert.equal(valueOf(r.ret, { c: true, d: true }), "d", "inner catch rethrow reaches the outer catch");
});

test("verif #10109: finally block runs on the merged conditional catch state", () => {
  const { r } = probe("conditionalThrowFinallyEffect", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), 12, "finally adds 10 to the catch arm value");
  assert.equal(valueOf(r.ret, { c: false }), 11, "finally adds 10 to the try-completion value");
});

test("verif #10109: empty finally keeps the conditional return merge (#10078)", () => {
  const { r } = probe("conditionalThrowFinallyKeep", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), 2, "catch return 2 under the thrown condition");
  assert.equal(valueOf(r.ret, { c: false }), 1, "try return 1 on the not-thrown path");
});

test("verif #10109: catch rethrow propagates only under the thrown condition", () => {
  const { r } = probe("conditionalThrowRethrow", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(thrownOf(r.thrown, { c: true }), true, "c=true: catch rethrows");
  assert.equal(thrownOf(r.thrown, { c: false }), false, "c=false: no throw");
  assert.equal(valueOf(r.ret, { c: false }), 5, "not-thrown path returns the try-completion value");
});

test("verif #10109: callee conditional throw merges the fallback assignment", () => {
  const { r } = probe("calleeThrowFallback", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), 9, "c=true: catch fallback");
  assert.equal(valueOf(r.ret, { c: false }), 7, "c=false: callee result");
});

test("verif #10109: callee conditional throw merges the catch return", () => {
  const { r } = probe("calleeThrowReturn", ["c"]);
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(valueOf(r.ret, { c: true }), 9, "c=true: catch return");
  assert.equal(valueOf(r.ret, { c: false }), 7, "c=false: callee return");
});
