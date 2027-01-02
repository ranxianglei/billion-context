/**
 * #10122 — verif number→string conversion.
 *
 * The translator constrained String(number) holes to digits-only, rejecting
 * valid JS renderings of negative/fractional numbers (`${-5}` could not equal
 * "-5"), and never folded constants (`String(7)` stayed an uninterpreted
 * hole). Constants now fold per JS Number::toString (-0 → "0", decimals, NaN
 * and ±Infinity spellings); symbolic numbers get a SOUND shape (optional '-',
 * decimal point, exponent, NaN/Infinity) that never excludes a real output.
 *
 * Solver-free: translateFunction probes + term/SMT2 inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx, smt2Of } from "../verif/terms.js";
import * as fixture from "./fixtures/verif-number-string.js";

const file = resolve(import.meta.dirname, "fixtures/verif-number-string.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op: string; c?: number | string | boolean; kids: readonly Node[]; toString(): string };
type ParamFactory = (ctx: Ctx) => Record<string, SymVal>;

function probe(fn: string, makeParams: ParamFactory = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  return { r, degradations: r.degradations };
}

function constString(fn: string, makeParams?: ParamFactory): string {
  const { r, degradations } = probe(fn, makeParams);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
  const t = (r.ret as { kind: "str"; t: Node }).t;
  assert.equal(typeof t.c, "string", `${fn} folds to a constant string (got ${String(t)})`);
  return t.c as string;
}

const numParams = (values: Record<string, number>): ParamFactory => (ctx) => {
  const params: Record<string, SymVal> = {};
  for (const [name, value] of Object.entries(values)) params[name] = { kind: "num", t: ctx.Real.val(value) };
  return params;
};

test("verif #10122: template interpolation folds constant numbers per JS ToString", () => {
  const expected: [string, string][] = [
    ["templateNegativeInt", "-5"],
    ["templatePositiveInt", "7"],
    ["templateDecimal", "1.5"],
    ["templateNegativeDecimal", "-2.25"],
    ["templateNegZero", "0"],
    ["templateExprFold", "5"],
  ];
  for (const [fn, want] of expected) assert.equal(constString(fn), want, fn);
});

test("verif #10122: String(number) folds constant numbers per JS ToString", () => {
  const expected: [string, string][] = [
    ["stringLiteralInt", "7"],
    ["stringLiteralNegative", "-5"],
    ["stringLiteralNegZero", "0"],
    ["stringLiteralDecimal", "1.5"],
    ["stringLiteralExponent", "1e+21"],
  ];
  for (const [fn, want] of expected) assert.equal(constString(fn), want, fn);
});

test("verif #10122: NaN and ±Infinity fold to their JS spellings", () => {
  assert.equal(constString("stringParam", numParams({ x: Number.NaN })), "NaN");
  assert.equal(constString("stringParam", numParams({ x: Infinity })), "Infinity");
  assert.equal(constString("stringParam", numParams({ x: -Infinity })), "-Infinity");
  assert.equal(constString("stringParam", numParams({ x: -0 })), "0");
  assert.equal(constString("stringParam", numParams({ x: -2.5 })), "-2.5");
});

test("verif #10122: the longest JS number rendering (25 chars) folds exactly", () => {
  assert.equal(
    constString("stringParam", numParams({ x: -0.0000049580805446329205 })),
    "-0.0000049580805446329205",
  );
});

test("verif #10122: symbolic template length bound admits the 25-char JS maximum", () => {
  const { r, degradations } = probe("templateParam", (ctx) => ({ x: { kind: "num", t: ctx.Real.const("x") } }));
  assert.deepEqual(degradations, [], "no degradations expected for templateParam");
  assert.equal(r.assumptions.length, 1, "template number-string carries one length assumption");
  const smt = String(r.assumptions[0]);
  assert.match(smt, /\(<= .* 25\.0\)/, `length bound must admit the 25-char JS maximum (got: ${smt})`);
  assert.ok(!/24\.0/.test(smt), `must not cap at 24 (got: ${smt})`);
});

test("verif #10122: constant number→string folds through string concatenation", () => {
  assert.equal(constString("concatNumString"), "-5");
  assert.equal(constString("stringConcatNum"), "1.5");
});

test("verif #10122: symbolic number→string stays symbolic with a sound shape", () => {
  for (const fn of ["stringParam", "templateParam"]) {
    const { r, degradations } = probe(fn, (ctx) => ({ x: { kind: "num", t: ctx.Real.const("x") } }));
    assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
    assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
    const t = (r.ret as { kind: "str"; t: Node }).t;
    assert.equal(typeof t.c, "undefined", `${fn} must not fold a symbolic number (got ${String(t)})`);
    const smt = smt2Of(r.ctx, []).smt2;
    assert.match(smt, /str\.in_re/, `${fn} constrains the number-string hole`);
    assert.match(smt, /"NaN"/, `${fn} shape admits NaN`);
    assert.match(smt, /"Infinity"/, `${fn} shape admits Infinity`);
    assert.match(smt, /"e"/, `${fn} shape admits exponent form`);
    assert.ok(smt.includes('(str.to_re ".")'), `${fn} shape admits a decimal point`);
    assert.ok(smt.includes('(re.opt (str.to_re "-"))'), `${fn} shape admits a leading minus`);
    // Negative control: the old digits-only constraint rejected "-5"/"1.5".
    assert.ok(
      !/str\.in_re\s+__numstr_\d+\s+\(re\.\+\s+\(re\.range "0" "9"\)\)/.test(smt),
      `${fn} must not constrain the hole to digits-only (got: ${smt})`,
    );
  }
});

test("verif #10122: a symbolic number string can start with a minus sign", () => {
  const { r, degradations } = probe("startsWithMinus", (ctx) => ({ x: { kind: "num", t: ctx.Real.const("x") } }));
  assert.deepEqual(degradations, [], "no degradations expected for startsWithMinus");
  assert.ok(r.ret && r.ret.kind === "bool", "startsWith returns a boolean");
  const t = (r.ret as { kind: "bool"; t: Node }).t;
  assert.equal(t.c, undefined, "prefix check stays symbolic (not folded to false)");
  assert.match(String(t), /str\.prefixof/, "models the prefix test");
});

type EvalEnv = Record<string, string | number | boolean>;

function evalStrTerm(t: Node, env: EvalEnv): string | number | boolean {
  if (t.c !== undefined) return t.c;
  if (t.kids.length === 0) {
    if (t.op in env) return env[t.op]!;
    throw new Error(`unbound term ${t.op}`);
  }
  if (t.op === "ite") {
    return evalStrTerm(t.kids[0]!, env) ? evalStrTerm(t.kids[1]!, env) : evalStrTerm(t.kids[2]!, env);
  }
  const f = (t.kids[0]!.c ?? t.kids[0]!.op) as string;
  if (t.op === "app1") {
    const a = evalStrTerm(t.kids[1]!, env);
    if (f === "not") return !a;
    throw new Error(`app1 ${f}`);
  }
  if (t.op === "app2") {
    const a = evalStrTerm(t.kids[1]!, env);
    const b = evalStrTerm(t.kids[2]!, env);
    switch (f) {
      case "str.++": return String(a) + String(b);
      case "=": return a === b;
      case "distinct": return a !== b;
      case "and": return Boolean(a) && Boolean(b);
      case "or": return Boolean(a) || Boolean(b);
      default: throw new Error(`app2 ${f}`);
    }
  }
  throw new Error(`op ${t.op}`);
}

const boolParams = (name: string): ParamFactory => (ctx) => {
  const params: Record<string, SymVal> = {};
  params[name] = { kind: "bool", t: ctx.Bool.const(name) };
  return params;
};

test("verif #10122: template interpolation honors conditional nullish tags", () => {
  const fns: [string, (c: boolean) => string][] = [
    ["templateTaggedNumberNull", fixture.templateTaggedNumberNull],
    ["templateTaggedNumberUndef", fixture.templateTaggedNumberUndef],
    ["templateTaggedStringUndef", fixture.templateTaggedStringUndef],
  ];
  for (const [fn, oracle] of fns) {
    const { r, degradations } = probe(fn, boolParams("c"));
    assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
    assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
    const t = (r.ret as { kind: "str"; t: Node }).t;
    assert.equal(typeof t.c, "undefined", `${fn} must not fold away the nullish arm (got ${String(t)})`);
    for (const c of [true, false]) {
      assert.equal(evalStrTerm(t, { c }), oracle(c), `${fn} c=${c}`);
    }
  }
});

test("verif #10122: string concatenation honors conditional nullish tags", () => {
  const fns: [string, (c: boolean) => string][] = [
    ["concatTaggedNumberLeft", fixture.concatTaggedNumberLeft],
    ["concatTaggedNumberRight", fixture.concatTaggedNumberRight],
  ];
  for (const [fn, oracle] of fns) {
    const { r, degradations } = probe(fn, boolParams("c"));
    assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
    assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
    const t = (r.ret as { kind: "str"; t: Node }).t;
    for (const c of [true, false]) {
      assert.equal(evalStrTerm(t, { c }), oracle(c), `${fn} c=${c}`);
    }
  }
});

test("verif #10122: String() honors conditional nullish tags", () => {
  const { r, degradations } = probe("stringCallTaggedNumber", boolParams("c"));
  assert.deepEqual(degradations, []);
  assert.ok(r.ret && r.ret.kind === "str");
  const t = (r.ret as { kind: "str"; t: Node }).t;
  for (const c of [true, false]) {
    assert.equal(evalStrTerm(t, { c }), fixture.stringCallTaggedNumber(c), `c=${c}`);
  }
});

test("verif #10122: tagged object interpolation degrades loudly", () => {
  const { r, degradations } = probe("templateTaggedObjectNull", boolParams("c"));
  assert.ok(r.ret && r.ret.kind === "any", `expected degraded any, got ${r.ret?.kind}`);
  assert.ok(
    degradations.some((d) => d.includes("tagged obj")),
    `expected a loud degradation for tagged object interpolation (got: ${degradations.join("; ")})`,
  );
});
