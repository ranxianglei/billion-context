/**
 * #10072 — verif translator Array.prototype.concat.
 *
 * The translator only picked the FIRST array argument (`args.find(isArr)`)
 * and dropped every remaining argument (arrays and scalars): `[1].concat(2,3)`
 * folded to a length-1 array. JS concat flattens each array argument one
 * level and appends every non-array argument as a single element; the
 * result length is recv.len + Σ(arg arrays' len | 1) and the slot vector
 * must stay aligned with the logical length (phantom tails dropped, holes
 * undefined). Unrepresentable/dynamic inputs degrade loudly instead of
 * folding to a wrong constant.
 *
 * Solver-free: only translateFunction probes + constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-array-concat.ts");

type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };
type ArrVal = Extract<SymVal, { kind: "arr" }>;

function probe(fn: string, extraParams: Record<string, SymVal> = {}) {
  const ctx = newCtx();
  const params: Record<string, SymVal> = { ...extraParams };
  const { exec } = translateFunction({ file, function: fn, params, ctx });
  const r = exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  return r;
}

const constNum = (v: SymVal | undefined): number | undefined =>
  v !== undefined && v.kind === "num" && typeof (v.t as Node).c === "number" ? ((v.t as Node).c as number) : undefined;

function probeArray(fn: string, extraParams: Record<string, SymVal> = {}) {
  const r = probe(fn, extraParams);
  assert.ok(r.ret && r.ret.kind === "arr", `${fn} returns an array term`);
  const arr = r.ret as ArrVal;
  const len = (arr.len as Node).c;
  assert.equal(typeof len, "number", `${fn} folds to a constant length`);
  return {
    len: len as number,
    slotCount: arr.elems.length,
    elems: arr.elems.map((e) => (e.kind === "num" ? constNum(e) : e.kind === "undef" ? undefined : `<${e.kind}>`)),
  };
}

function evalNum(t: Node, env: Record<string, number>): number {
  if (t.kids.length === 0) {
    if (typeof t.c === "number") return t.c;
    if (t.op in env) return env[t.op]!;
    throw new Error(`unexpected leaf term: ${t.op}`);
  }
  if (t.op === "ite") return evalBool(t.kids[0]!, env) ? evalNum(t.kids[1]!, env) : evalNum(t.kids[2]!, env);
  const fn = t.kids[0]!.op;
  const arg = (i: number) => evalNum(t.kids[i]!, env);
  if (fn === "to_real") return arg(1);
  if (fn === "+") return arg(1) + arg(2);
  if (fn === "-") return arg(1) - arg(2);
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
  if (fn === "<") return num(1) < num(2);
  if (fn === "<=") return num(1) <= num(2);
  if (fn === ">") return num(1) > num(2);
  if (fn === ">=") return num(1) >= num(2);
  throw new Error(`unexpected boolean application: ${fn}`);
}

test("verif #10072: scalar arguments are appended as elements", () => {
  const a = probeArray("concatScalars");
  assert.equal(a.len, 3);
  assert.deepEqual(a.elems, [1, 2, 3]);
  assert.equal(a.slotCount, 3, "slot vector stays aligned with the logical length");
});

test("verif #10072: [1].concat(2,3).length folds to 3 (was 1)", () => {
  const r = probe("concatScalarsLength");
  assert.ok(r.ret && r.ret.kind === "num", "returns a numeric term");
  assert.equal((r.ret as { kind: "num"; t: Node }).t.c, 3);
});

test("verif #10072: element read past the receiver hits the appended scalar", () => {
  const r = probe("concatScalarRead");
  assert.ok(r.ret && r.ret.kind === "num", "returns a numeric term");
  assert.equal((r.ret as { kind: "num"; t: Node }).t.c, 3);
});

test("verif #10072: array arguments are flattened one level", () => {
  const a = probeArray("concatArrays");
  assert.equal(a.len, 4);
  assert.deepEqual(a.elems, [1, 2, 3, 4]);
  const len = probe("concatArraysLength");
  assert.equal((len.ret as { kind: "num"; t: Node }).t.c, 4);
});

test("verif #10072: mixed array and scalar arguments keep JS order", () => {
  const a = probeArray("concatMixed");
  assert.equal(a.len, 5);
  assert.deepEqual(a.elems, [1, 2, 3, 4, 5]);
  const len = probe("concatMixedLength");
  assert.equal((len.ret as { kind: "num"; t: Node }).t.c, 5);
});

test("verif #10072: concat on an empty receiver flattens all arguments", () => {
  const a = probeArray("concatFromEmpty");
  assert.equal(a.len, 3);
  assert.deepEqual(a.elems, [1, 2, 3]);
});

test("verif #10072: concat with no arguments returns the receiver", () => {
  const a = probeArray("concatNoArgs");
  assert.equal(a.len, 2);
  assert.deepEqual(a.elems, [1, 2]);
});

test("verif #10072: undefined and null arguments append as elements", () => {
  const a = probeArray("concatUndefinedNull");
  assert.equal(a.len, 3);
  assert.deepEqual(a.elems, [1, undefined, "<null>"]);
});

test("verif #10072: receiver phantom tail is dropped and later args land at the logical index", () => {
  const a = probeArray("concatPhantomTail");
  assert.equal(a.len, 2);
  assert.equal(a.slotCount, 2, "no phantom slots left in the result vector");
  assert.deepEqual(a.elems, [1, 4]);
  const read = probe("concatPhantomTailRead");
  assert.equal((read.ret as { kind: "num"; t: Node }).t.c, 4, "result[1] is the appended 4, not a phantom slot");
});

test("verif #10072: symbolic scalar argument is appended, length still folds", () => {
  const ctx = newCtx();
  const x: SymVal = { kind: "num", t: ctx.Real.const("x") };
  const r = probe("concatSymbolicScalar", { x });
  assert.ok(r.ret && r.ret.kind === "arr", "returns an array term");
  const arr = r.ret as ArrVal;
  assert.equal((arr.len as Node).c, 2, "[1].concat(x).length is 2");
  assert.equal(arr.elems.length, 2);
  assert.equal((arr.elems[1] as { kind: "num"; t: Node }).t.op, "x");
});

test("verif #10072: dynamic-length array argument last keeps length semantics", () => {
  const ctx = newCtx();
  const lenT = ctx.Real.const("n");
  const xs: SymVal = {
    kind: "arr",
    elems: [
      { kind: "num", t: ctx.Real.val(3) },
      { kind: "num", t: ctx.Real.val(4) },
    ],
    len: lenT,
  };
  const r = probe("concatDynamicArrayLast", { xs });
  assert.ok(r.ret && r.ret.kind === "num", "returns a numeric term");
  const t = (r.ret as { kind: "num"; t: Node }).t;
  assert.equal(evalNum(t, { n: 0 }), 2, "2 + 0");
  assert.equal(evalNum(t, { n: 2 }), 4, "2 + 2");
});

test("verif #10072: dynamic-length array before another argument degrades loudly", () => {
  const ctx = newCtx();
  const xs: SymVal = {
    kind: "arr",
    elems: [{ kind: "num", t: ctx.Real.val(3) }],
    len: ctx.Real.const("n"),
  };
  const { exec } = translateFunction({ file, function: "concatDynamicBeforeScalar", params: { xs }, ctx });
  const r = exec();
  assert.ok(
    r.degradations.some((d) => d.includes("concat")),
    `expected a concat degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "any", "unrepresentable argument order yields an opaque value");
});

test("verif #10072: degraded (any) argument degrades loudly instead of dropping it", () => {
  const ctx = newCtx();
  const a: SymVal = {
    kind: "arr",
    elems: [{ kind: "num", t: ctx.Real.val(1) }],
    len: ctx.Real.val(1),
  };
  const { exec } = translateFunction({ file, function: "concatUnknownArg", params: { a, x: { kind: "any" } }, ctx });
  const r = exec();
  assert.ok(
    r.degradations.some((d) => d.includes("concat")),
    `expected a concat degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "any", "unknown concat argument yields an opaque value");
});
