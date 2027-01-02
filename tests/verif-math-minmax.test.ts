/**
 * #10076 — verif translator Math.min / Math.max semantics.
 *
 * Zero-arg Math.min()/Math.max() crashed translation with
 * "Reduce of empty array with no initial value" (real JS: +Infinity/-Infinity,
 * neither representable in SMT Real → must degrade loudly).
 * Non-numeric args were silently skipped as identity, so Math.min(1, undefined)
 * folded to 1 while JS ToNumber produces NaN. Now constants coerce via
 * ToNumber exactly (null→0, ""→0, "2"→2, false→0) and non-coercible or
 * non-finite args degrade loudly with an opaque result.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-math-minmax.ts");

type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };

function run(fn: string, params: Record<string, SymVal> = {}) {
  const ctx = newCtx();
  const { exec } = translateFunction({ file, function: fn, params, ctx });
  return exec();
}

function probeConst(fn: string): number {
  const r = run(fn);
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a numeric term`);
  const c = (r.ret as { kind: "num"; t: Node }).t.c;
  assert.equal(typeof c, "number", `${fn} folds to a numeric constant`);
  return c as number;
}

function assertDegrades(fn: string, word: string): void {
  const r = run(fn);
  assert.ok(
    r.degradations.some((d) => d.includes(word)),
    `${fn}: expected a ${word} degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "any", `${fn}: degraded min/max yields an opaque value`);
}

test("verif #10076: zero-arg Math.min/max do not throw and degrade loudly", () => {
  assertDegrades("minZeroArg", "Math.min");
  assertDegrades("maxZeroArg", "Math.max");
  const minR = run("minZeroArg");
  assert.ok(
    minR.degradations.some((d) => d.includes("Infinity")),
    `Math.min() degradation should name the unrepresentable Infinity (got: ${minR.degradations.join("; ")})`,
  );
  const maxR = run("maxZeroArg");
  assert.ok(
    maxR.degradations.some((d) => d.includes("-Infinity")),
    `Math.max() degradation should name the unrepresentable -Infinity (got: ${maxR.degradations.join("; ")})`,
  );
});

test("verif #10076: single-arg Math.min/max return the argument", () => {
  assert.equal(probeConst("minSingle"), 5);
  assert.equal(probeConst("maxSingle"), 5);
});

test("verif #10076: multi-arg all-numeric min/max stay exact", () => {
  assert.equal(probeConst("minMulti"), 1);
  assert.equal(probeConst("maxMulti"), 3);
});

test("verif #10076: constant non-numeric args coerce via ToNumber exactly", () => {
  assert.equal(probeConst("minNull"), 0);
  assert.equal(probeConst("maxNull"), 1);
  assert.equal(probeConst("minStringNumeric"), 1);
  assert.equal(probeConst("maxStringNumeric"), 2);
  assert.equal(probeConst("minEmptyString"), 0);
  assert.equal(probeConst("maxBoolFalse"), 0);
});

test("verif #10076: undefined/NaN/Infinity args degrade loudly instead of being skipped", () => {
  assertDegrades("minUndefined", "Math.min");
  assertDegrades("maxUndefined", "Math.max");
  assertDegrades("minNaNString", "Math.min");
  assertDegrades("maxInfinityString", "Math.max");
  const r = run("minUndefined");
  assert.notEqual(r.ret?.kind, "num", "Math.min(1, undefined) must not silently fold to 1");
});

test("verif #10076: -0 boundary stays numeric (SMT Real has no signed zero)", () => {
  // JS: Math.min(-0, 0) = -0, Math.max(-0, 0) = 0, Math.min(-0) = -0.
  // SMT Real cannot distinguish -0 from 0, so the folded constant is 0 (not a degradation).
  for (const fn of ["minNegZero", "maxNegZero", "minNegZeroSingle"]) {
    const got = probeConst(fn);
    assert.ok(got === 0, `${fn}: expected numeric 0, got ${got}`);
  }
});

function evalBool(t: Node, env: Record<string, number>): boolean {
  if (t.kids.length === 0) {
    if (typeof t.c === "boolean") return t.c;
    throw new Error(`unexpected bool leaf: ${t.op}`);
  }
  const fn = t.kids[0]!.op;
  const arg = (i: number) => evalNum(t.kids[i]!, env);
  if (fn === "<=") return arg(1) <= arg(2);
  if (fn === ">=") return arg(1) >= arg(2);
  if (fn === "<") return arg(1) < arg(2);
  if (fn === ">") return arg(1) > arg(2);
  if (fn === "=") return arg(1) === arg(2);
  throw new Error(`unsupported bool op ${fn}`);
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
  if (fn === "to_real" || fn === "to_int") return arg(1);
  throw new Error(`unsupported op ${fn}`);
}

function probeSymbolicNum(fn: string): Node {
  const ctx = newCtx();
  const params: Record<string, SymVal> = { x: { kind: "num", t: ctx.Real.const("x") } };
  const r = translateFunction({ file, function: fn, params, ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a numeric term`);
  return (r.ret as { kind: "num"; t: Node }).t;
}

test("verif #10076: symbolic all-numeric min/max match JS min/max", () => {
  const minT = probeSymbolicNum("minSymbolic");
  const maxT = probeSymbolicNum("maxSymbolic");
  const singleT = probeSymbolicNum("minSingleSymbolic");
  for (const x of [-10, -0.5, -0, 0, 2.7, 5, 100]) {
    assert.equal(evalNum(minT, { x }), Math.min(x, 5), `Math.min(${x}, 5)`);
    assert.equal(evalNum(maxT, { x }), Math.max(x, 5), `Math.max(${x}, 5)`);
    assert.equal(evalNum(singleT, { x }), Math.min(x), `Math.min(${x})`);
  }
});

test("verif #10076: symbolic arg mixes with ToNumber-coerced constant args", () => {
  const t = probeSymbolicNum("minSymbolicNull");
  for (const x of [-3, 0, 4]) {
    assert.equal(evalNum(t, { x }), Math.min(x, null as unknown as number), `Math.min(${x}, null)`);
  }
});
