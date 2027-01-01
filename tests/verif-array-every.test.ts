/**
 * #10047 — verif translator Array.prototype.every/some visit only indices < length.
 *
 * The translator folded every into the conjunction over ALL slots including the
 * phantom tail beyond len, so an empty/partial array with every(_ => true)
 * folded false (JS true). JS visits only indices 0..len-1; slots past len are
 * neutral for every (conjunction with true) and never satisfy some.
 *
 * Solver-free: translateFunction probes, constant-term inspection, and a small
 * JS evaluator over the emitted term for the symbolic-length cases.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-array-every.ts");

type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };

function probe(fn: string, params: Record<string, SymVal> = {}) {
  const ctx = newCtx();
  const { exec } = translateFunction({ file, function: fn, params, ctx });
  const r = exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "bool", `${fn} returns a boolean term`);
  return (r.ret as { kind: "bool"; t: Node }).t;
}

function evalTerm(t: Node, env: Record<string, number>): number | boolean {
  if (t.kids.length === 0) {
    if (typeof t.c === "number" || typeof t.c === "boolean") return t.c;
    if (t.op === "true") return true;
    if (t.op === "false") return false;
    if (t.op in env) return env[t.op]!;
    throw new Error(`unbound leaf ${t.op}`);
  }
  if (t.op === "ite") return evalTerm(t.kids[0]!, env) ? evalTerm(t.kids[1]!, env) : evalTerm(t.kids[2]!, env);
  const fn = t.kids[0]!.op;
  const args = t.kids.slice(1).map((k) => evalTerm(k, env));
  switch (fn) {
    case "and": return args.every((v) => v === true);
    case "or": return args.some((v) => v === true);
    case "not": return !args[0];
    case ">=": return (args[0] as number) >= (args[1] as number);
    case ">": return (args[0] as number) > (args[1] as number);
    case "<=": return (args[0] as number) <= (args[1] as number);
    case "<": return (args[0] as number) < (args[1] as number);
    case "=": return args[0] === args[1];
    case "to_real": return args[0];
    case "to_int": return Math.floor(args[0] as number);
    default: throw new Error(`unsupported op ${fn}`);
  }
}

test("verif #10047: every on an empty array folds true", () => {
  assert.equal(probe("everyEmptyLiteral").c, true, "[].every(() => true) is true");
});

test("verif #10047: every ignores phantom slots of a zero-length array", () => {
  // [1,2,3].slice(2,1) has len 0 but 3 phantom slots — every(_ => true) is true
  assert.equal(probe("everySliceEmpty").c, true, "phantom tail must not fail every");
});

test("verif #10047: every on a partial array checks only live slots", () => {
  // [1,2,3].slice(0,1) has len 1 (live slot 1) plus phantom tail
  assert.equal(probe("everySlicePartial").c, true, "live element passes, phantom tail ignored");
});

test("verif #10047: every false case still folds false", () => {
  assert.equal(probe("everyAllPass").c, true, "[1,2,3].every(x => x > 0) is true");
  assert.equal(probe("everyOneFails").c, false, "[1,2,3].every(x => x > 2) is false");
});

test("verif #10047: symbolic-length every guards each index by i < len", () => {
  const ctx = newCtx();
  const n = ctx.Real.const("n");
  const x = ctx.Real.const("x");
  const xs: SymVal = { kind: "arr", elems: [{ kind: "num", t: x }, { kind: "num", t: x }], len: n };
  const t = probe("everySymbolicLen", { xs });
  for (const len of [0, 1, 2]) {
    for (const val of [-1, 0.5]) {
      const expected = len === 0 ? true : val > 0;
      assert.equal(evalTerm(t, { n: len, x: val }), expected, `every over len=${len} val=${val}`);
    }
  }
});

test("verif #10047: some semantics unchanged (empty false, live slot satisfies)", () => {
  assert.equal(probe("someEmptyLiteral").c, false, "[].some(() => true) is false");
  assert.equal(probe("someSlicePartial").c, true, "live slot satisfies some");
  assert.equal(probe("someOnePasses").c, true, "[1,2,3].some(x => x > 2) is true");
  assert.equal(probe("someAllFail").c, false, "[1,2,3].some(x => x > 5) is false");
});

test("verif #10047: symbolic-length some matches JS for all lengths", () => {
  const ctx = newCtx();
  const n = ctx.Real.const("n");
  const x = ctx.Real.const("x");
  const xs: SymVal = { kind: "arr", elems: [{ kind: "num", t: x }, { kind: "num", t: x }], len: n };
  const t = probe("someSymbolicLen", { xs });
  for (const len of [0, 1, 2]) {
    for (const val of [-1, 0.5]) {
      const expected = len > 0 && val > 0;
      assert.equal(evalTerm(t, { n: len, x: val }), expected, `some over len=${len} val=${val}`);
    }
  }
});
