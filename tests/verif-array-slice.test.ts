/**
 * #10025 — verif translator Array.prototype.slice bounds.
 *
 * The translator clamped no bound: only negative indices wrapped (+len), so
 * [1,2,3].slice(0,10) folded to a length-10 array (real: 3) and a start past
 * the real length stayed unclamped. JS applies ToIntegerOrInfinity to each
 * bound, wraps negatives (+len), clamps BOTH into [0, len] and returns
 * max(0, end - start) elements.
 *
 * Solver-free: only translateFunction probes + constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-array-slice.ts");

type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };
type ArrVal = Extract<SymVal, { kind: "arr" }>;

function probe(fn: string, numericParams: Record<string, number> = {}) {
  const ctx = newCtx();
  const params: Record<string, SymVal> = {};
  for (const [name, value] of Object.entries(numericParams)) params[name] = { kind: "num", t: ctx.Real.val(value) };
  const { exec } = translateFunction({ file, function: fn, params, ctx });
  const r = exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  return r;
}

const constNum = (v: SymVal | undefined): number | undefined =>
  v !== undefined && v.kind === "num" && typeof (v.t as Node).c === "number" ? ((v.t as Node).c as number) : undefined;

function probeArray(fn: string, numericParams: Record<string, number> = {}) {
  const r = probe(fn, numericParams);
  assert.ok(r.ret && r.ret.kind === "arr", `${fn} returns an array term`);
  const arr = r.ret as ArrVal;
  const len = (arr.len as Node).c;
  assert.equal(typeof len, "number", `${fn} folds to a constant length`);
  return {
    len: len as number,
    elems: arr.elems.map((e) => (e.kind === "num" ? constNum(e) : e.kind === "undef" ? undefined : `<${e.kind}>`)),
  };
}

test("verif #10025: slice clamps end to the real length", () => {
  const a = probeArray("sliceClampEnd");
  assert.equal(a.len, 3, "slice(0,10) on [1,2,3] has length 3");
  assert.deepEqual(a.elems, [1, 2, 3]);
});

test("verif #10025: slice(0,10).length folds to 3, not 10", () => {
  const r = probe("sliceClampEndLength");
  assert.ok(r.ret && r.ret.kind === "num", "returns a numeric term");
  assert.equal((r.ret as { kind: "num"; t: Node }).t.c, 3);
});

test("verif #10025: negative start still wraps to the last two elements", () => {
  const a = probeArray("sliceNegativeStart");
  assert.equal(a.len, 2);
  assert.deepEqual(a.elems, [2, 3, undefined]);
});

test("verif #10025: start after end yields length 0", () => {
  const a = probeArray("sliceStartAfterEnd");
  assert.equal(a.len, 0);
  assert.deepEqual(a.elems.map(() => undefined), [undefined, undefined, undefined]);
});

test("verif #10025: start past the length yields length 0", () => {
  const a = probeArray("sliceStartPastLength");
  assert.equal(a.len, 0);
});

test("verif #10025: symbolic end is clamped to the real length", () => {
  const past = probe("sliceSymbolicEnd", { n: 10 });
  assert.equal((past.ret as { kind: "num"; t: Node }).t.c, 3, "slice(0, n).length with n=10 clamps to 3");
  const inRange = probe("sliceSymbolicEnd", { n: 1 });
  assert.equal((inRange.ret as { kind: "num"; t: Node }).t.c, 1, "n=1 stays 1");
});

test("verif #10025: symbolic start clamps to the real length", () => {
  const past = probe("sliceSymbolicStart", { n: 10 });
  assert.equal((past.ret as { kind: "num"; t: Node }).t.c, 0, "slice(n).length with n=10 is 0");
  const inRange = probe("sliceSymbolicStart", { n: 1 });
  assert.equal((inRange.ret as { kind: "num"; t: Node }).t.c, 2, "slice(1).length on [1,2,3] is 2");
});

test("verif #10025: non-numeric slice bound degrades loudly", () => {
  const ctx = newCtx();
  const { exec } = translateFunction({ file, function: "sliceNonNumeric", params: {}, ctx });
  const r = exec();
  assert.ok(
    r.degradations.some((d) => d.includes("slice")),
    `expected a slice degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "any", "degraded slice yields an opaque value");
});

function evalNum(t: Node, env: Record<string, number>): number {
  if (t.kids.length === 0) {
    if (typeof t.c === "number") return t.c;
    if (t.op in env) return env[t.op]!;
    throw new Error(`unexpected leaf term: ${t.op}`);
  }
  if (t.op === "ite") return evalBool(t.kids[0]!, env) ? evalNum(t.kids[1]!, env) : evalNum(t.kids[2]!, env);
  const fn = t.kids[0]!.op;
  const arg = (i: number) => evalNum(t.kids[i]!, env);
  if (fn === "to_int") return Math.floor(arg(1));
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

function probeSymbolicNum(fn: string): Node {
  const ctx = newCtx();
  const params: Record<string, SymVal> = { n: { kind: "num", t: ctx.Real.const("n") } };
  const r = translateFunction({ file, function: fn, params, ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a numeric term`);
  return (r.ret as { kind: "num"; t: Node }).t;
}

test("verif #10025: symbolic slice bounds match real JS across the index domain", () => {
  const endT = probeSymbolicNum("sliceSymbolicEnd");
  const startT = probeSymbolicNum("sliceSymbolicStart");
  const samples = [-Infinity, -5, -2.7, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2, 2.7, 3, 5, 10, Infinity];
  for (const n of samples) {
    const expectedEnd = [1, 2, 3].slice(0, n).length;
    const expectedStart = [1, 2, 3].slice(n).length;
    if (Number.isFinite(n)) {
      assert.equal(evalNum(endT, { n }), expectedEnd, `slice(0, ${n}).length`);
      assert.equal(evalNum(startT, { n }), expectedStart, `slice(${n}).length`);
    }
  }
});

test("verif #10025: string-receiver slice semantics unchanged", () => {
  for (const [fn, expected] of [
    ["stringSliceNegative", "ef"],
    ["stringSliceSwap", ""],
    ["stringSliceOneArg", "cdef"],
  ] as const) {
    const r = probe(fn);
    assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
    assert.equal((r.ret as { kind: "str"; t: Node }).t.c, expected, fn);
  }
});
