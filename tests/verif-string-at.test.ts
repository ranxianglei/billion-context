/**
 * #10077 — verif translator String.prototype.at / charCodeAt out-of-range
 * semantics.
 *
 * The old translation mapped SMT str.at's out-of-range "" straight back to
 * JS (so `"abc".at(9) === undefined` folded false) and emitted
 * `(str.to_code (str.at "abc" 9))` for charCodeAt — undefined in SMT-LIB
 * where JS returns NaN. at() now folds undefined/wraps/ToIntegerOrInfinity
 * and carries out-of-range on the undefUnder tag; charCodeAt folds exact
 * code units or degrades loudly (never a bare to_code on an empty str.at).
 *
 * Solver-free: translateFunction probes, constant-term inspection, and a
 * small JS evaluator over the emitted terms for symbolic cases.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-string-at.ts");

type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };
type ParamFactory = (ctx: ReturnType<typeof newCtx>) => Record<string, SymVal>;

function probeRaw(fn: string, makeParams: ParamFactory = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, degradations };
}

function probe(fn: string, makeParams: ParamFactory = () => ({})) {
  const { r, degradations } = probeRaw(fn, makeParams);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret, `${fn} returns a value`);
  return r;
}

function constString(fn: string, makeParams?: ParamFactory): string {
  const r = probe(fn, makeParams);
  assert.equal(r.ret!.kind, "str", `${fn} returns a string term`);
  const t = (r.ret as { kind: "str"; t: Node }).t;
  assert.equal(typeof t.c, "string", `${fn} folds to a constant string`);
  return t.c as string;
}

function constNumber(fn: string, makeParams?: ParamFactory): number {
  const r = probe(fn, makeParams);
  assert.equal(r.ret!.kind, "num", `${fn} returns a number term`);
  const t = (r.ret as { kind: "num"; t: Node }).t;
  assert.equal(typeof t.c, "number", `${fn} folds to a constant number`);
  return t.c as number;
}

function constBool(fn: string, makeParams?: ParamFactory): boolean {
  const r = probe(fn, makeParams);
  assert.equal(r.ret!.kind, "bool", `${fn} returns a bool term`);
  const t = (r.ret as { kind: "bool"; t: Node }).t;
  assert.equal(typeof t.c, "boolean", `${fn} folds to a constant bool`);
  return t.c as boolean;
}

function boolTerm(fn: string, makeParams: ParamFactory): Node {
  const r = probe(fn, makeParams);
  assert.equal(r.ret!.kind, "bool", `${fn} returns a bool term`);
  return (r.ret as { kind: "bool"; t: Node }).t;
}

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
  if (fn === "str.to_code") {
    const s = evalStr(t.kids[1]!, env);
    return s.length === 1 ? s.codePointAt(0)! : -1;
  }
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
  if (fn === "str.at") {
    const s = evalStr(t.kids[1]!, env);
    const i = evalNum(t.kids[2]!, env);
    return i >= 0 && i < s.length ? s[i]! : "";
  }
  throw new Error(`unexpected string application: ${fn}`);
}

function collectOps(t: Node, out: string[] = []): string[] {
  out.push(t.op);
  for (const k of t.kids) collectOps(k, out);
  return out;
}

test("verif #10077: constant-receiver at() matches JS wrap/trunc/out-of-range", () => {
  assert.equal(constString("atInRange"), "b");
  assert.equal(constString("atNegativeWrap"), "c");
  assert.equal(constString("atFractionalIndex"), "b");
  assert.equal(constString("atNegativeFractionalIndex"), "c");
  assert.equal(constString("atStringIndex"), "b");
  assert.equal(constBool("atInRangeEqualsB"), true, "at(1) === \"b\" folds true");
  assert.equal(constBool("atNegativeWrapEqualsC"), true, "at(-1) === \"c\" folds true");

  const out = probe("atOutOfRangeValue");
  assert.equal(out.ret!.kind, "undef", "at(9) out of range is undefined, not \"\"");
  assert.equal(constBool("atOutOfRangeIsUndef"), true, "at(9) === undefined folds true");
  assert.equal(constBool("atNegativeOutOfRangeIsUndef"), true, "at(-9) === undefined folds true");
});

test("verif #10077: charCodeAt folds in-range code units and degrades out-of-range", () => {
  assert.equal(constNumber("charCodeAtInRange"), 98);
  assert.equal(constNumber("charCodeAtFractional"), 98);
  assert.equal(constNumber("charCodeAtStringIndex"), 98);
  assert.equal(constBool("charCodeAtInRangeEquals98"), true, "charCodeAt(1) === 98 folds true");
  assert.equal(constBool("charCodeAtInRangeIsNaN"), false);

  for (const fn of ["charCodeAtOutOfRange", "charCodeAtOutOfRangeIsNaN", "charCodeAtNegative"]) {
    const { r, degradations } = probeRaw(fn);
    assert.equal(r.ret!.kind, "any", `${fn} must not produce a numeric term for NaN`);
    assert.ok(
      degradations.some((d) => d.includes("charCodeAt")),
      `expected explicit charCodeAt degradation for ${fn} (got: ${degradations.join("; ") || "none"})`,
    );
  }
});

test("verif #10077: non-numeric symbolic indices degrade loudly", () => {
  const atRes = probeRaw("atNonNumericIndex", (ctx) => ({ raw: { kind: "str", t: ctx.String.const("raw") } }));
  assert.equal(atRes.r.ret!.kind, "any");
  assert.ok(atRes.degradations.some((d) => d.includes("at with non-numeric index")));

  const ccRes = probeRaw("charCodeAtNonNumericIndex", (ctx) => ({ raw: { kind: "str", t: ctx.String.const("raw") } }));
  assert.equal(ccRes.r.ret!.kind, "any");
  assert.ok(ccRes.degradations.some((d) => d.includes("charCodeAt with non-numeric index")));
});

test("verif #10077: symbolic index on a constant receiver keeps JS undefined semantics", () => {
  const isUndefT = boolTerm("atSymbolicIndexIsUndef", (ctx) => ({
    i: { kind: "num", t: ctx.Real.const("i") },
  }));
  const valueRet = probe("atSymbolicIndexValue", (ctx) => ({
    i: { kind: "num", t: ctx.Real.const("i") },
  }));
  assert.equal(valueRet.ret!.kind, "str");
  const valueT = (valueRet.ret as { kind: "str"; t: Node }).t;
  assert.equal(typeof valueT.c, "undefined", "symbolic index must not fold to a constant");
  assert.equal(valueT.op, "ite", "symbolic index returns a symbolic ite, not an empty string");

  const samples = [-9, -4, -3.5, -1.9, -1, -0.5, 0, 0.5, 1, 1.9, 2, 2.5, 3, 9];
  for (const i of samples) {
    const env: Env = { nums: { i }, strs: {} };
    assert.equal(evalBool(isUndefT, env), "abc".at(i) === undefined, `at(${i}) === undefined`);
    assert.equal(evalStr(valueT, env), "abc".at(i) ?? "", `at(${i}) value`);
  }
});

test("verif #10077: symbolic receiver at() tracks JS undefined semantics", () => {
  const symT = boolTerm("atSymbolicReceiverIsUndef", (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
    i: { kind: "num", t: ctx.Real.const("i") },
  }));
  const constIdxT = boolTerm("atSymbolicReceiverConstIndexIsUndef", (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
  }));
  const valueRet = probe("atSymbolicReceiverValue", (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
    i: { kind: "num", t: ctx.Real.const("i") },
  }));
  assert.equal(valueRet.ret!.kind, "str");
  const valueT = (valueRet.ret as { kind: "str"; t: Node }).t;
  assert.equal(typeof valueT.c, "undefined", "symbolic receiver stays symbolic");

  const strings = ["", "a", "abc", "hello"];
  const indices = [-6, -3, -1, -0.5, 0, 1, 2, 4, 10];
  for (const s of strings) {
    assert.equal(
      evalBool(constIdxT, { nums: {}, strs: { s } }),
      s.at(-1) === undefined,
      `${JSON.stringify(s)}.at(-1) === undefined`,
    );
    for (const i of indices) {
      const env: Env = { nums: { i }, strs: { s } };
      assert.equal(evalBool(symT, env), s.at(i) === undefined, `${JSON.stringify(s)}.at(${i}) === undefined`);
      const want = s.at(i);
      if (want !== undefined) {
        assert.equal(evalStr(valueT, env), want, `${JSON.stringify(s)}.at(${i}) value`);
      }
    }
  }
});

test("verif #10077: symbolic charCodeAt is in-range under an explicit assumption", () => {
  const idx = probe("charCodeAtSymbolicIndex", (ctx) => ({
    i: { kind: "num", t: ctx.Real.const("i") },
  }));
  assert.equal(idx.ret!.kind, "num");
  assert.equal(idx.assumptions.length, 1, "out-of-range NaN is excluded by an explicit assumption");
  const idxTerm = (idx.ret as { kind: "num"; t: Node }).t;
  assert.ok(
    !collectOps(idxTerm).includes("str.at") && !collectOps(idxTerm).includes("str.to_code"),
    "constant receiver uses an exact code-unit ite, never str.at/to_code",
  );
  const idxAsum = idx.assumptions[0] as unknown as Node;
  for (const i of [-2, -0.5, 0, 0.9, 1, 1.9, 2, 2.5, 3, 9]) {
    const env: Env = { nums: { i }, strs: {} };
    const inRange = Number.isInteger(Math.trunc(i)) && Math.trunc(i) >= 0 && Math.trunc(i) < 3;
    assert.equal(evalBool(idxAsum, env), inRange, `in-range assumption for i=${i}`);
    if (inRange) assert.equal(evalNum(idxTerm, env), "abc".charCodeAt(i), `charCodeAt(${i})`);
  }

  const sym = probe("charCodeAtSymbolicReceiver", (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
  }));
  assert.equal(sym.ret!.kind, "num");
  assert.equal(sym.assumptions.length, 1, "symbolic receiver requires an in-range assumption for to_code");
  const symTerm = (sym.ret as { kind: "num"; t: Node }).t;
  assert.ok(collectOps(symTerm).includes("str.to_code"), "symbolic receiver uses str.to_code");
  const symAsum = sym.assumptions[0] as unknown as Node;
  for (const s of ["", "a", "abc"]) {
    const env: Env = { nums: {}, strs: { s } };
    assert.equal(evalBool(symAsum, env), s.length > 0, `in-range assumption for ${JSON.stringify(s)}`);
    if (s.length > 0) assert.equal(evalNum(symTerm, env), s.charCodeAt(0), `${JSON.stringify(s)}.charCodeAt(0)`);
  }
});
