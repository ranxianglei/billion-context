/**
 * #10126 — verif scalar truthiness ignored conditional null/undefined.
 *
 * A scalar carrying a nullUnder/undefUnder tag is falsy on the tagged path.
 * truthy() only consulted undefUnder, so `let x = 5; if (c) x = null;
 * return x ? 1 : 0` folded to the constant 1 while real JS yields 0 when c
 * is true; `!x`, `x || 2` and `x && 2` share the same truthiness read.
 * Unknown shapes must degrade loudly instead of returning a silent any.
 *
 * Solver-free probes: translateFunction + term evaluation under assignments,
 * compared against real JS execution of the same fixture bodies (node:vm).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { translateFunction, type SymVal } from "../verif/symbolic.js";
import { newCtx, type Context } from "../verif/terms.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/verif-scalar-truthiness.ts");

type TNode = { op?: string; c?: number | string | boolean; kids?: readonly TNode[]; toString(): string };
type TaggedVal = SymVal & { t?: TNode; undefUnder?: TNode; nullUnder?: TNode };

const fixtureSrc = readFileSync(FIXTURE, "utf8");
const fnNames = [...fixtureSrc.matchAll(/export function (\w+)/g)].map((m) => m[1]!);
const jsSrc = fixtureSrc
  .replace(
    /export function (\w+)\(([^)]*)\)\s*:[^{]+\{/g,
    (_m, name: string, params: string) => `function ${name}(${params.replace(/:\s*[^,)]+/g, "")}){`,
  )
  .replace(/\blet (\w+): [^=]+= /g, "let $1 = ")
  .replace(/\bconst (\w+): [^=]+= /g, "const $1 = ");
const real = vm.runInNewContext(`${jsSrc}\n;({${fnNames.join(",")}})`) as Record<string, (...args: unknown[]) => unknown>;

type ProbeResult = { ret: TaggedVal | null; degradations: string[] };

function probe(fn: string, params: (ctx: Context) => Record<string, SymVal> = () => ({})): ProbeResult {
  const ctx = newCtx();
  const r = translateFunction({ file: FIXTURE, function: fn, params: params(ctx), ctx }).exec();
  return {
    ret: r.ret as TaggedVal | null,
    degradations: r.degradations.filter((d) => !d.startsWith("template")),
  };
}

function ev(t: TNode, env: Record<string, unknown>): unknown {
  const kids = t.kids ?? [];
  if (kids.length === 0) {
    if (t.c !== undefined) return t.c;
    return env[t.op!];
  }
  if (t.op === "ite") return ev(kids[0]!, env) ? ev(kids[1]!, env) : ev(kids[2]!, env);
  if (t.op === "app1") {
    const f = kids[0]!.op!;
    const a = ev(kids[1]!, env);
    if (f === "not") return !a;
    if (f === "-") return -(a as number);
    if (f === "str.len") return String(a).length;
    if (f === "to_real") return Number(a);
    throw new Error(`unhandled app1: ${f}`);
  }
  if (t.op === "app2") {
    const f = kids[0]!.op!;
    const a = ev(kids[1]!, env), b = ev(kids[2]!, env);
    if (f === "and") return Boolean(a) && Boolean(b);
    if (f === "or") return Boolean(a) || Boolean(b);
    if (f === "=") return a === b;
    if (f === "distinct") return a !== b;
    if (f === "+") return (a as number) + (b as number);
    if (f === "-") return (a as number) - (b as number);
    if (f === "*") return (a as number) * (b as number);
    throw new Error(`unhandled app2: ${f}`);
  }
  throw new Error(`unhandled op: ${t.op}`);
}

function checkAgainstJs(fn: string, paramNames: string[], combos: unknown[][]): void {
  const p = probe(fn, (ctx) => {
    const out: Record<string, SymVal> = {};
    for (const n of paramNames) {
      const kind = combos[0]![paramNames.indexOf(n)];
      if (typeof kind === "boolean") out[n] = { kind: "bool", t: ctx.Bool.const(n) };
      else if (typeof kind === "number") out[n] = { kind: "num", t: ctx.Real.const(n) };
      else out[n] = { kind: "str", t: ctx.String.const(n) };
    }
    return out;
  });
  assert.deepEqual(p.degradations, [], `${fn}: no degradations (got: ${p.degradations.join("; ")})`);
  assert.ok(p.ret, `${fn}: has a return value`);
  for (const combo of combos) {
    const env = Object.fromEntries(paramNames.map((n, i) => [n, combo[i]]));
    const model = ev(p.ret!.t!, env);
    const expected = real[fn]!(...combo);
    assert.equal(model, expected, `${fn}(${combo.map((v) => JSON.stringify(v)).join(",")}): model ${JSON.stringify(model)} vs JS ${JSON.stringify(expected)}`);
  }
}

test("#10126: conditional null/undefined scalars are falsy on the tagged path (ternary repro)", () => {
  checkAgainstJs("condNullTernary", ["c"], [[true], [false]]);
  checkAgainstJs("condUndefTernary", ["c"], [[true], [false]]);
  checkAgainstJs("condZeroTernary", ["c"], [[true], [false]]);
  checkAgainstJs("condNullBoolTernary", ["c", "b"], [[true, true], [true, false], [false, true], [false, false]]);
  checkAgainstJs("condUndefNumTernary", ["c", "n"], [[true, 0], [true, 7], [false, 0], [false, 7]]);
  checkAgainstJs("condNullStrTernary", ["c", "s"], [[true, "x"], [true, ""], [false, "x"], [false, ""]]);
});

test("#10126: logical not on conditionally nullish scalars follows the tag", () => {
  checkAgainstJs("condNullNot", ["c"], [[true], [false]]);
  checkAgainstJs("condUndefNot", ["c"], [[true], [false]]);
});

test("#10126: || and && on conditionally nullish scalars follow the tag", () => {
  checkAgainstJs("condNullOr", ["c"], [[true], [false]]);
  checkAgainstJs("condUndefOr", ["c"], [[true], [false]]);
  checkAgainstJs("condNullAnd", ["c"], [[true], [false]]);
  checkAgainstJs("condUndefAnd", ["c"], [[true], [false]]);
  checkAgainstJs("condNullOrBool", ["c"], [[true], [false]]);
});

test("#10126: conditional null on objects and arrays keeps existing truthiness", () => {
  checkAgainstJs("condObjTernary", ["c"], [[true], [false]]);
  checkAgainstJs("condArrTernary", ["c"], [[true], [false]]);
});

test("#10126: definite falsy and truthy values keep their constant truthiness", () => {
  const falsy = ["defNullTernary", "defUndefTernary", "defZeroTernary", "defEmptyStrTernary", "defFalseTernary"];
  const truthy = ["defObjTernary", "defArrTernary", "defNumTernary", "defStrTernary", "defTrueTernary"];
  for (const fn of [...falsy, ...truthy]) {
    const p = probe(fn);
    assert.deepEqual(p.degradations, [], `${fn}: no degradations`);
    assert.equal(ev(p.ret!.t!, {}), real[fn]!(), `${fn}: matches real JS`);
  }
  for (const fn of ["defNullNot", "defZeroNot", "defEmptyStrNot", "defFalseNot", "defObjNot"]) {
    const p = probe(fn);
    assert.deepEqual(p.degradations, [], `${fn}: no degradations`);
    assert.equal(p.ret?.kind, "bool", `${fn}: boolean result`);
    assert.equal(ev(p.ret!.t!, {}), real[fn]!(), `${fn}: matches real JS`);
  }
  for (const fn of ["defZeroOr", "defEmptyStrOr", "defFalseOr", "defObjOrTernary", "defZeroAnd", "defObjAnd"]) {
    const p = probe(fn);
    assert.deepEqual(p.degradations, [], `${fn}: no degradations`);
    assert.equal(ev(p.ret!.t!, {}), real[fn]!(), `${fn}: matches real JS`);
  }
});

test("#10126: unknown truthiness degrades loudly for !, || and &&", () => {
  for (const fn of ["notUnknown", "orUnknown", "andUnknown"]) {
    const p = probe(fn, () => ({ x: { kind: "any" } }));
    assert.equal(p.ret?.kind, "any", `${fn}: unknown operand yields any`);
    assert.ok(p.degradations.length > 0, `${fn}: records a degradation (got: ${p.degradations.join("; ")})`);
  }
});
