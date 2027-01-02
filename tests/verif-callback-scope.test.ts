/**
 * #10130 — verif closure callback writes landed in the wrong branch scope.
 *
 * invokeCallback defaulted its closure env and write-back target to the
 * translateFunction top-level frame, so a callback running inside an if/else
 * branch either threw on branch-local bindings or mutated the LIVE frame
 * before mergeBranch — `let s = 0; const a = [1,2,3]; if (c) { a.forEach(v =>
 * s += v) } return s` folded `(ite c 0 6)` while real JS yields 6 for c=true
 * and 0 for c=false. Callback writes must land in the call-site (branch)
 * frame and merge under the branch condition; unmodelable callbacks degrade
 * loudly.
 *
 * Solver-free: translateFunction probes + term evaluation under assignments,
 * compared against real JS execution of the same fixture bodies.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction, type SymVal } from "../verif/symbolic.js";
import { newCtx, type Context } from "../verif/terms.js";
import * as real from "./fixtures/verif-callback-scope.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/verif-callback-scope.ts");

type TNode = { op?: string; c?: number | string | boolean; kids?: readonly TNode[] };
type TaggedVal = SymVal & { t?: TNode };

function ev(t: TNode, env: Record<string, unknown>): unknown {
  const kids = t.kids ?? [];
  if (kids.length === 0) {
    if (t.c !== undefined) return t.c;
    if (t.op === "true") return true;
    if (t.op === "false") return false;
    if (t.op !== undefined && t.op in env) return env[t.op];
    throw new Error(`unbound term leaf: ${t.op}`);
  }
  if (t.op === "ite") return ev(kids[0]!, env) ? ev(kids[1]!, env) : ev(kids[2]!, env);
  if (t.op === "app1") {
    const f = kids[0]!.op;
    const a = ev(kids[1]!, env);
    if (f === "not") return !a;
    if (f === "-") return -(a as number);
    if (f === "to_real") return Number(a);
    if (f === "to_int") return Math.trunc(Number(a));
    throw new Error(`unhandled app1: ${f}`);
  }
  if (t.op === "app2") {
    const f = kids[0]!.op;
    const a = ev(kids[1]!, env);
    const b = ev(kids[2]!, env);
    switch (f) {
      case "and": return Boolean(a) && Boolean(b);
      case "or": return Boolean(a) || Boolean(b);
      case "=": return a === b;
      case "distinct": return a !== b;
      case "+": return (a as number) + (b as number);
      case "-": return (a as number) - (b as number);
      case "*": return (a as number) * (b as number);
      case "mod": return (a as number) % (b as number);
      case ">": return (a as number) > (b as number);
      case ">=": return (a as number) >= (b as number);
      case "<": return (a as number) < (b as number);
      case "<=": return (a as number) <= (b as number);
      default: throw new Error(`unhandled app2: ${f}`);
    }
  }
  throw new Error(`unhandled op: ${t.op}`);
}

function probe(fn: string, paramNames: string[] = ["c"]) {
  const ctx = newCtx();
  const params: Record<string, SymVal> = {};
  for (const n of paramNames) params[n] = { kind: "bool", t: ctx.Bool.const(n) };
  const r = translateFunction({ file: FIXTURE, function: fn, params, ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { ret: r.ret as TaggedVal | null, degradations };
}

function checkBool(fn: string, combos: boolean[][], paramNames: string[] = ["c"]): void {
  const p = probe(fn, paramNames);
  assert.deepEqual(p.degradations, [], `${fn}: no degradations (got: ${p.degradations.join("; ")})`);
  assert.ok(p.ret && p.ret.t, `${fn}: returns a term`);
  const realFn = (real as unknown as Record<string, (...args: unknown[]) => unknown>)[fn]!;
  for (const combo of combos) {
    const env = Object.fromEntries(paramNames.map((n, i) => [n, combo[i]]));
    const model = ev(p.ret!.t!, env);
    const expected = realFn(...combo);
    assert.equal(
      model,
      expected,
      `${fn}(${combo.map((v) => JSON.stringify(v)).join(",")}): model ${JSON.stringify(model)} vs JS ${JSON.stringify(expected)}`,
    );
  }
}

test("#10130: forEach inside an if branch writes the branch frame and merges by condition", () => {
  checkBool("branchForEach", [[true], [false]]);
  checkBool("branchForEachWithIndex", [[true], [false]]);
  checkBool("branchWriteBeforeForEach", [[true], [false]]);
});

test("#10130: forEach outside any branch keeps the unconditional write", () => {
  const p = probe("topForEach", []);
  assert.deepEqual(p.degradations, [], "topForEach: no degradations");
  assert.equal(p.ret?.kind, "num", "topForEach returns a numeric term");
  assert.equal(ev(p.ret!.t!, {}), real.topForEach());
  assert.equal(ev(p.ret!.t!, {}), 6);
});

test("#10130: if/else arms with different forEach accumulations merge with ite", () => {
  checkBool("ifElseForEach", [[true], [false]]);
  assert.equal(real.ifElseForEach(true), 6);
  assert.equal(real.ifElseForEach(false), 60);
});

test("#10130: named and branch-defined callbacks write the branch frame", () => {
  checkBool("namedCallbackBranch", [[true], [false]]);
  checkBool("branchDefinedCallback", [[true], [false]]);
});

test("#10130: nested arrow callbacks accumulate into the enclosing branch frame", () => {
  checkBool("nestedForEachBranch", [[true], [false]]);
  assert.equal(real.nestedForEachBranch(true), 66);
});

test("#10130: callback writes to branch-local vs captured vs callback-local bindings", () => {
  checkBool("branchLocalCallback", [[true], [false]]);
  checkBool("callbackLocalNotCaptured", [[true], [false]]);
  checkBool("outerLocalUntouched", [[true], [false]]);
  assert.equal(real.branchLocalCallback(true), 6);
  assert.equal(real.callbackLocalNotCaptured(true), 60);
  assert.equal(real.outerLocalUntouched(true), 13);
  assert.equal(real.outerLocalUntouched(false), 7);
});

test("#10130: map/every/filter callbacks inside branches keep their scope", () => {
  checkBool("branchMapPick", [[true], [false]]);
  checkBool("branchMapWithWrite", [[true], [false]]);
  checkBool("branchEvery", [[true], [false]]);
  checkBool("branchFilterLength", [[true], [false]]);
});

test("#10130: callback conditionals inside a branch merge under both conditions", () => {
  checkBool("branchCallbackConditional", [[true, true], [true, false], [false, true], [false, false]], ["c", "d"]);
});

test("#10130: unmodelable callbacks degrade loudly instead of folding silently", () => {
  for (const fn of ["unknownCallback", "unknownCallbackInBranch"]) {
    const ctx = newCtx();
    const params: Record<string, SymVal> = { x: { kind: "any" } };
    if (fn === "unknownCallbackInBranch") params.c = { kind: "bool", t: ctx.Bool.const("c") };
    const r = translateFunction({ file: FIXTURE, function: fn, params, ctx }).exec();
    const degradations = r.degradations.filter((d) => !d.startsWith("template"));
    assert.ok(
      degradations.length > 0,
      `${fn}: records a loud degradation (got: ${degradations.join("; ") || "none"})`,
    );
  }
});
