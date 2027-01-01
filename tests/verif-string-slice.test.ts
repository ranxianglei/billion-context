/**
 * #10054 — verif translator String.prototype.slice semantics.
 *
 * The constant-receiver fold treated non-computable indices as 0/omitted:
 * "abcdef".slice("2") folded to "abcdef" (real: "cdef"), and a symbolic end
 * (numC undefined) folded "hello".slice(0, end) to "hello".
 *
 * Solver-free: translateFunction probes + constant-term / term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-string-slice.ts");

type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };
type ParamFactory = (ctx: ReturnType<typeof newCtx>) => Record<string, SymVal>;

function probe(fn: string, makeParams: ParamFactory = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, degradations };
}

const paramsFromNumbers = (values: Record<string, number>): ParamFactory => (ctx) => {
  const params: Record<string, SymVal> = {};
  for (const [name, value] of Object.entries(values)) params[name] = { kind: "num", t: ctx.Real.val(value) };
  return params;
};

function constString(fn: string, makeParams?: ParamFactory): string {
  const { r, degradations } = probe(fn, makeParams);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
  const t = (r.ret as { kind: "str"; t: Node }).t;
  assert.equal(typeof t.c, "string", `${fn} folds to a constant string`);
  return t.c as string;
}

function symbolicString(fn: string, makeParams: ParamFactory) {
  const { r, degradations } = probe(fn, makeParams);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
  const t = (r.ret as { kind: "str"; t: Node }).t;
  assert.equal(typeof t.c, "undefined", `${fn} must stay symbolic, not fold to a constant`);
  return t;
}

test("verif #10054: constant string indices convert via ToIntegerOrInfinity", () => {
  const expected: [string, string][] = [
    ["sliceStringDigitStart", "cdef"],
    ["sliceStringDigitEnd", "abc"],
    ["sliceStringDigitsBoth", "bcd"],
    ["sliceStringNumericTrunc", "cdef"],
    ["sliceStringNegativeDigit", "ef"],
    ["sliceStringNaNString", "abcdef"],
    ["sliceStringInfinity", ""],
    ["sliceStringBoolean", "bcdef"],
    ["sliceStringNull", "abcdef"],
    ["sliceStringUndefinedStart", "ab"],
    ["sliceStringUndefinedEnd", "abcdef"],
  ];
  for (const [fn, want] of expected) assert.equal(constString(fn), want, fn);
});

test("verif #10054: constant bounds clamp and truncate like JS slice", () => {
  const expected: [string, string][] = [
    ["sliceConstNegativeWrap", "ef"],
    ["sliceConstNegativeBoth", "de"],
    ["sliceConstClampEnd", "cdef"],
    ["sliceConstStartPastEnd", ""],
    ["sliceConstNegativePastStart", "abcdef"],
    ["sliceConstNegativePastEnd", ""],
    ["sliceConstSwap", ""],
    ["sliceConstFractional", "bcd"],
    ["sliceConstNoArgs", "abcdef"],
  ];
  for (const [fn, want] of expected) assert.equal(constString(fn), want, fn);
});

test("verif #10054: concrete parameter bounds match real JS across the index domain", () => {
  const samples = [Number.NaN, -Infinity, -100, -2.7, -0.5, 0, 1.9, 10, Infinity];
  for (const i of samples) {
    assert.equal(
      constString("sliceConstReceiverParamStart", paramsFromNumbers({ i })),
      "abcdef".slice(i),
      `slice(${i})`,
    );
    for (const j of samples) {
      assert.equal(
        constString("sliceConstReceiverParamBoth", paramsFromNumbers({ i, j })),
        "abcdef".slice(i, j),
        `slice(${i}, ${j})`,
      );
    }
  }
});

type Env = { nums: Record<string, number>; strs: Record<string, string> };

function evalNum(t: Node, env: Env): number {
  if (t.kids.length === 0) {
    if (typeof t.c === "number") return t.c;
    if (t.op in env.nums) return env.nums[t.op]!;
    throw new Error(`unexpected numeric leaf: ${t.op}`);
  }
  if (t.op === "ite") return evalBool(t.kids[0]!, env) ? evalNum(t.kids[1]!, env) : evalNum(t.kids[2]!, env);
  const fn = t.kids[0]!.op;
  const arg = (i: number) => evalNum(t.kids[i]!, env);
  if (fn === "to_int") return Math.floor(arg(1));
  if (fn === "to_real") return arg(1);
  if (fn === "+") return arg(1) + arg(2);
  if (fn === "-") return arg(1) - arg(2);
  if (fn === "str.len") return evalStr(t.kids[1]!, env).length;
  throw new Error(`unexpected numeric application: ${fn}`);
}

function evalBool(t: Node, env: Env): boolean {
  if (t.kids.length === 0 && typeof t.c === "boolean") return t.c;
  if (t.op === "ite") return evalBool(t.kids[0]!, env) ? evalBool(t.kids[1]!, env) : evalBool(t.kids[2]!, env);
  const fn = t.kids[0]!.op;
  const num = (i: number) => evalNum(t.kids[i]!, env);
  const bool = (i: number) => evalBool(t.kids[i]!, env);
  if (fn === "and") return bool(1) && bool(2);
  if (fn === "or") return bool(1) || bool(2);
  if (fn === "not") return !bool(1);
  if (fn === "=") return num(1) === num(2);
  if (fn === "<") return num(1) < num(2);
  if (fn === "<=") return num(1) <= num(2);
  if (fn === ">") return num(1) > num(2);
  if (fn === ">=") return num(1) >= num(2);
  throw new Error(`unexpected boolean application: ${fn}`);
}

function evalStr(t: Node, env: Env): string {
  if (t.kids.length === 0) {
    if (typeof t.c === "string") return t.c;
    if (t.op in env.strs) return env.strs[t.op]!;
    throw new Error(`unexpected string leaf: ${t.op}`);
  }
  if (t.op === "ite") return evalBool(t.kids[0]!, env) ? evalStr(t.kids[1]!, env) : evalStr(t.kids[2]!, env);
  const fn = t.kids[0]!.op;
  if (fn === "str.substr") {
    const s = evalStr(t.kids[1]!, env);
    const off = evalNum(t.kids[2]!, env);
    const len = evalNum(t.kids[3]!, env);
    return off >= s.length ? "" : s.slice(off, off + len);
  }
  throw new Error(`unexpected string application: ${fn}`);
}

test("verif #10054: symbolic numeric bounds on a constant receiver never fold", () => {
  const endT = symbolicString("sliceConstReceiverSymbolicEnd", (ctx) => ({
    end: { kind: "num", t: ctx.Real.const("end") },
  }));
  const startT = symbolicString("sliceConstReceiverSymbolicStart", (ctx) => ({
    start: { kind: "num", t: ctx.Real.const("start") },
  }));
  const bothT = symbolicString("sliceConstReceiverSymbolicBoth", (ctx) => ({
    start: { kind: "num", t: ctx.Real.const("start") },
    end: { kind: "num", t: ctx.Real.const("end") },
  }));
  const samples = [-10, -5.5, -1.5, -1, -0.5, 0, 0.5, 1, 1.9, 4.9, 5, 10];
  for (const n of samples) {
    assert.equal(evalStr(endT, { nums: { end: n }, strs: {} }), "hello".slice(0, n), `slice(0, ${n})`);
    assert.equal(evalStr(startT, { nums: { start: n }, strs: {} }), "hello".slice(n), `slice(${n})`);
  }
  const pairs: [number, number][] = [
    [0, 0],
    [0, 2],
    [0, 10],
    [0, -1],
    [1, 4],
    [-2, 10],
    [-10, 2],
    [4, 1],
    [1.9, 4.9],
    [-1.5, 2.5],
    [3, -1],
    [10, 20],
    [-100, 100],
  ];
  for (const [start, end] of pairs) {
    assert.equal(
      evalStr(bothT, { nums: { start, end }, strs: {} }),
      "hello".slice(start, end),
      `slice(${start}, ${end})`,
    );
  }
});

test("verif #10054: symbolic receiver string/numeric bounds match JS", () => {
  const digitT = symbolicString("sliceSymbolicReceiverStringIndex", (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
  }));
  for (const s of ["abcdef", "ab", ""]) {
    assert.equal(evalStr(digitT, { nums: {}, strs: { s } }), s.slice(2), `slice("2") on ${JSON.stringify(s)}`);
  }
  const startT = symbolicString("sliceSymbolicReceiverStart", (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
    i: { kind: "num", t: ctx.Real.const("i") },
  }));
  const bothT = symbolicString("sliceSymbolicReceiverBoth", (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
    i: { kind: "num", t: ctx.Real.const("i") },
    j: { kind: "num", t: ctx.Real.const("j") },
  }));
  const samples = [-8, -2.7, -1, -0.5, 0, 1.9, 3, 6, 10];
  for (const s of ["abcdef", "hi", ""]) {
    for (const i of samples) {
      assert.equal(evalStr(startT, { nums: { i }, strs: { s } }), s.slice(i), `slice(${i}) on ${JSON.stringify(s)}`);
    }
    for (const i of samples) {
      for (const j of samples) {
        assert.equal(
          evalStr(bothT, { nums: { i, j }, strs: { s } }),
          s.slice(i, j),
          `slice(${i}, ${j}) on ${JSON.stringify(s)}`,
        );
      }
    }
  }
});

test("verif #10054: non-convertible index degrades loudly, never as a silent zero", () => {
  const cases: [string, ParamFactory][] = [
    ["sliceConstReceiverSymbolicStringIndex", (ctx) => ({ raw: { kind: "str", t: ctx.String.const("raw") } })],
    ["sliceAnyIndex", () => ({ raw: { kind: "any" } })],
  ];
  for (const [fn, makeParams] of cases) {
    const { r, degradations } = probe(fn, makeParams);
    assert.equal(r.ret?.kind, "any", `${fn} yields an opaque value`);
    assert.ok(
      degradations.some((d) => d.includes("slice")),
      `expected explicit slice degradation for ${fn} (got: ${degradations.join("; ") || "none"})`,
    );
  }
});
