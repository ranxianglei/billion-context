/**
 * #10189 — array element-write length semantics.
 *
 * JS: `a[i] = v` overwrites when i < length, appends when i == length
 * (length becomes i+1) and extends with holes when i > length. The
 * translator used `i > length` for growth, so `a[a.length] = v` folded the
 * old length and `a[4] = v` left holes unmodeled. Indexes that cannot be
 * modeled exactly (symbolic index, negative/fractional key, or index beyond
 * the slot capacity) must degrade loudly instead of silently keeping the
 * wrong length/value.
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
import * as fixture from "./fixtures/verif-array-write-growth.js";

const file = resolve(import.meta.dirname, "fixtures/verif-array-write-growth.ts");

type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };

function evalTerm(t: Node, env: Record<string, string | number | boolean> = {}): string | number | boolean {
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

const noParams: Params = () => ({});

function probe(fn: string, params: Params = noParams, allowDegradations = false) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  if (!allowDegradations) {
    assert.deepEqual(r.degradations, [], `no degradations expected for ${fn} (got: ${r.degradations.join("; ")})`);
  }
  return r;
}

function evalNum(r: ReturnType<typeof probe>, env?: Record<string, number>): number {
  assert.equal(r.ret?.kind, "num", "numeric return term");
  return evalTerm((r.ret as { kind: "num"; t: Node }).t, env) as number;
}

test("verif #10189: a[a.length] = v appends and grows length", () => {
  assert.equal(evalNum(probe("appendAtLength")), fixture.appendAtLength());
  assert.equal(evalNum(probe("appendAtLength")), 3, "a=[1,2]; a[a.length]=9 leaves length 3 (was 2)");
  assert.equal(evalNum(probe("appendAtLengthValue")), fixture.appendAtLengthValue());
  assert.equal(evalNum(probe("appendAtLengthValue")), 9, "appended slot holds the written value");
});

test("verif #10189: overwrite below length keeps length unchanged (negative gate)", () => {
  assert.equal(evalNum(probe("overwriteLength")), fixture.overwriteLength());
  assert.equal(evalNum(probe("overwriteLength")), 2, "a[0]=5 must not grow length");
  assert.equal(evalNum(probe("overwriteValue")), fixture.overwriteValue());
  assert.equal(evalNum(probe("overwriteValue")), 7, "overwritten slot holds the written value");
});

test("verif #10189: a[i] = v with i > length extends with holes", () => {
  assert.equal(evalNum(probe("extendHolesLength")), fixture.extendHolesLength());
  assert.equal(evalNum(probe("extendHolesLength")), 5, "a=[1,2]; a[4]=9 leaves length 5");
  assert.equal(evalNum(probe("extendHolesValue")), fixture.extendHolesValue());
  assert.equal(evalNum(probe("extendHolesValue")), 9, "extended slot holds the written value");
  assert.equal(evalNum(probe("extendHoleIsUndefined")), fixture.extendHoleIsUndefined());
  assert.equal(evalNum(probe("extendHoleIsUndefined")), 1, "hole slots read as undefined");
});

test("verif #10189: empty array append and max modeled index boundary", () => {
  assert.equal(evalNum(probe("appendEmpty")), fixture.appendEmpty());
  assert.equal(evalNum(probe("appendEmpty")), 15, "a=[]; a[0]=5 leaves length 1 and value 5");
  assert.equal(evalNum(probe("extendToCapacity")), fixture.extendToCapacity());
  assert.equal(evalNum(probe("extendToCapacity")), 8, "index 7 is the last modeled slot (length 8)");
});

test("verif #10189: symbolic-length a[a.length] = v degrades loudly (no silent read corruption)", () => {
  const r = probe("appendSymbolic", (ctx) => ({
    a: {
      kind: "arr",
      elems: [
        { kind: "num", t: ctx.Real.val(1) },
        { kind: "num", t: ctx.Real.val(2) },
      ],
      len: ctx.Real.const("n"),
    },
  }), true);
  assert.ok(
    r.degradations.some((d) => d.includes("array element write with symbolic index")),
    `expected loud symbolic-length append degradation, got: ${r.degradations.join("; ")}`,
  );
  assert.equal(fixture.appendSymbolic([1, 2, 3, 4, 5]), 6, "JS oracle: append grows length 5 to 6");
});

test("verif #10189: merged conditional array append degrades loudly (review counterexample)", () => {
  const ctx = newCtx();
  const r = translateFunction({
    file,
    function: "appendMergedConditional",
    params: { flag: { kind: "bool", t: ctx.Bool.const("flag") } },
    ctx,
  }).exec();
  assert.ok(
    r.degradations.some((d) => d.includes("array element write with symbolic index")),
    `expected loud degradation for merged-length append, got: ${r.degradations.join("; ")}`,
  );
  assert.equal(fixture.appendMergedConditional(true), 1, "JS oracle: flag=true -> length 3, a[3] undefined -> 1");
  assert.equal(fixture.appendMergedConditional(false), 0, "JS oracle: flag=false -> length 4, a[3] is the appended 9 -> 0");
});

test("verif #10189: index beyond modeled capacity degrades loudly (JS oracle extends)", () => {
  const r = probe("beyondCapacity", noParams, true);
  assert.ok(
    r.degradations.some((d) => d.includes("array element write index 8 exceeds modeled capacity 8")),
    `expected loud capacity degradation, got: ${r.degradations.join("; ")}`,
  );
  assert.equal(fixture.beyondCapacity(), 9, "JS oracle: a[8]=9 grows length to 9 (not modeled)");
});

test("verif #10189: negative and fractional numeric keys degrade loudly", () => {
  const neg = probe("negativeIndex", noParams, true);
  assert.ok(
    neg.degradations.some((d) => d.includes("array element write with non-array-index numeric key")),
    `expected loud negative-key degradation, got: ${neg.degradations.join("; ")}`,
  );
  assert.equal(fixture.negativeIndex(), 2, "JS oracle: a[-1]=9 is a property write, length stays 2");
  const frac = probe("fractionalIndex", noParams, true);
  assert.ok(
    frac.degradations.some((d) => d.includes("array element write with non-array-index numeric key")),
    `expected loud fractional-key degradation, got: ${frac.degradations.join("; ")}`,
  );
  assert.equal(fixture.fractionalIndex(), 2, "JS oracle: a[1.5]=9 is a property write, length stays 2");
});

test("verif #10189: symbolic index write degrades loudly (JS oracle depends on value)", () => {
  const r = (() => {
    const ctx = newCtx();
    const out = translateFunction({
      file,
      function: "symbolicIndex",
      params: {
        a: { kind: "arr", elems: [{ kind: "num", t: ctx.Real.val(1) }, { kind: "num", t: ctx.Real.val(2) }], len: ctx.Real.val(2) },
        i: { kind: "num", t: ctx.Real.const("i") },
      },
      ctx,
    }).exec();
    return out;
  })();
  assert.ok(
    r.degradations.some((d) => d.includes("array element write with symbolic index")),
    `expected loud symbolic-index degradation, got: ${r.degradations.join("; ")}`,
  );
  assert.equal(fixture.symbolicIndex([1, 2], 2), 3, "JS oracle: symbolic i=2 appends (length 3)");
  assert.equal(fixture.symbolicIndex([1, 2], 0), 2, "JS oracle: symbolic i=0 overwrites (length 2)");
});
