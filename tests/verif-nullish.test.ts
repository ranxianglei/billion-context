/**
 * #10053 — verif translator nullish coalescing ignores conditional absence.
 *
 * `a ?? b` must take `b` only when `a` is definitely undefined/null. A value
 * carrying undefUnder/nullUnder (map.get miss arms, strict branch merges)
 * is conditionally absent: the result is ite(missing, b, a), and the result
 * must keep the fallback's absence tags scaled by that condition. Constants
 * undefined/null fold to `b`; definitely present values fold to `a` without
 * evaluating the right operand.
 *
 * Solver-free: only translateFunction probes + term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-nullish.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op?: string; c?: number | string | boolean; kids?: readonly Node[]; toString(): string };
type TaggedVal = SymVal & { t?: Node; undefUnder?: Node; nullUnder?: Node; fields?: Map<string, SymVal> };

function probe(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { ctx, ret: r.ret as TaggedVal | null, degradations };
}

function assertNoDegradations(degradations: string[], label: string): void {
  assert.deepEqual(degradations, [], `${label}: no degradations (got: ${degradations.join("; ")})`);
}

test("verif #10053: constant undefined/null fold to the fallback", () => {
  const u = probe("undefConst", (ctx) => ({ u: { kind: "undef" }, fallback: { kind: "str", t: ctx.String.val("f") } }));
  assertNoDegradations(u.degradations, "undefined ?? fallback");
  assert.equal(u.ret?.kind, "str");
  assert.equal(u.ret?.t?.c, "f", "undefined ?? fallback folds to the fallback");

  const n = probe("nullConst", (ctx) => ({ n: { kind: "null" }, fallback: { kind: "str", t: ctx.String.val("f") } }));
  assertNoDegradations(n.degradations, "null ?? fallback");
  assert.equal(n.ret?.kind, "str");
  assert.equal(n.ret?.t?.c, "f", "null ?? fallback folds to the fallback");
});

test("verif #10053: definitely present values fold to the left operand", () => {
  const p = probe("presentConst", (ctx) => ({ keep: { kind: "str", t: ctx.String.val("keep") }, fallback: { kind: "str", t: ctx.String.val("f") } }));
  assertNoDegradations(p.degradations, "present ?? fallback");
  assert.equal(p.ret?.kind, "str");
  assert.equal(p.ret?.t?.c, "keep", "present ?? fallback folds to the left operand");
});

test("verif #10053: definitely present left operand short-circuits the right", () => {
  const p = probe("presentSkipsRight", (ctx) => ({ keep: { kind: "str", t: ctx.String.val("keep") } }));
  assertNoDegradations(p.degradations, "present ?? degraded right");
  assert.equal(p.ret?.kind, "str");
  assert.equal(p.ret?.t?.c, "keep", "the right operand must not be evaluated");
});

test("verif #10053: map.get(k) ?? fallback matches JS for constant and symbolic keys", () => {
  const hits = probe("mapGet", (ctx) => ({ k: { kind: "str", t: ctx.String.val("k") } }));
  assertNoDegradations(hits.degradations, "map hit");
  assert.equal(hits.ret?.kind, "num");
  assert.equal(hits.ret?.t?.c, 2, "k === 'k' keeps the map value");

  const miss = probe("mapGet", (ctx) => ({ k: { kind: "str", t: ctx.String.val("x") } }));
  assertNoDegradations(miss.degradations, "map miss");
  assert.equal(miss.ret?.kind, "num");
  assert.equal(miss.ret?.t?.c, 7, "k !== 'k' takes the fallback");

  const symbolic = probe("mapGet", (ctx) => ({ k: { kind: "str", t: ctx.String.const("K") } }));
  assertNoDegradations(symbolic.degradations, "symbolic map key");
  assert.equal(symbolic.ret?.kind, "num");
  assert.equal(symbolic.ret?.t?.c, undefined, "symbolic key must not fold to the map value");
  assert.equal(symbolic.ret?.t?.op, "ite", "conditional absence yields an ite");
  assert.equal(symbolic.ret?.t?.kids?.[1]?.c, 7, "missing branch is the fallback");
  assert.equal(symbolic.ret?.t?.kids?.[2]?.c, 2, "present branch is the map value");
});

test("verif #10053: undefUnder scalars yield ite(missing, fallback, value)", () => {
  const p = probe("maybeUndefParam", (ctx) => ({
    x: { kind: "str", t: ctx.String.val("s"), undefUnder: ctx.Bool.const("u") } as SymVal,
    fallback: { kind: "str", t: ctx.String.val("f") },
  }));
  assertNoDegradations(p.degradations, "maybe-undefined scalar");
  assert.equal(p.ret?.kind, "str");
  assert.equal(p.ret?.t?.c, undefined, "conditionally present value must not fold");
  assert.equal(p.ret?.t?.op, "ite", "conditional absence yields an ite");
  assert.equal(p.ret?.t?.kids?.[1]?.c, "f", "missing branch is the fallback");
  assert.equal(p.ret?.t?.kids?.[2]?.c, "s", "present branch is the original value");
  assert.equal(p.ret?.undefUnder, undefined, "?? with a present fallback is never undefined");
  assert.equal(p.ret?.nullUnder, undefined, "?? with a present fallback is never null");
});

test("verif #10053: nullUnder scalars yield ite(missing, fallback, value)", () => {
  const p = probe("maybeNullParam", (ctx) => ({
    x: { kind: "str", t: ctx.String.val("s"), nullUnder: ctx.Bool.const("n") } as SymVal,
    fallback: { kind: "str", t: ctx.String.val("f") },
  }));
  assertNoDegradations(p.degradations, "maybe-null scalar");
  assert.equal(p.ret?.kind, "str");
  assert.equal(p.ret?.t?.op, "ite", "conditional absence yields an ite");
  assert.equal(p.ret?.t?.kids?.[1]?.c, "f");
  assert.equal(p.ret?.t?.kids?.[2]?.c, "s");
  assert.equal(p.ret?.nullUnder, undefined, "?? with a present fallback is never null");
});

test("verif #10053: the fallback's undefUnder survives scaled by the missing condition", () => {
  const p = probe("maybeUndefUndefined", (ctx) => ({
    x: { kind: "str", t: ctx.String.val("s"), undefUnder: ctx.Bool.const("u") } as SymVal,
    fallback: { kind: "str", t: ctx.String.val("f"), undefUnder: ctx.Bool.const("v") } as SymVal,
  }));
  assertNoDegradations(p.degradations, "tagged fallback");
  assert.equal(p.ret?.kind, "bool");
  assert.equal(String(p.ret?.t), "(and u v)", "result is undefined exactly when both operands are absent");
});

test("verif #10053: literal null/undefined fallbacks map the absence tag to the right kind", () => {
  const toNull = probe("maybeUndefToNullEqNull", (ctx) => ({
    x: { kind: "str", t: ctx.String.val("s"), undefUnder: ctx.Bool.const("u") } as SymVal,
  }));
  assertNoDegradations(toNull.degradations, "x ?? null");
  assert.equal(toNull.ret?.kind, "bool");
  assert.equal(String(toNull.ret?.t), "u", "x ?? null is null exactly when x is absent");

  const toUndef = probe("maybeNullToUndefinedEqUndefined", (ctx) => ({
    x: { kind: "str", t: ctx.String.val("s"), nullUnder: ctx.Bool.const("n") } as SymVal,
  }));
  assertNoDegradations(toUndef.degradations, "x ?? undefined");
  assert.equal(toUndef.ret?.kind, "bool");
  assert.equal(String(toUndef.ret?.t), "n", "x ?? undefined is undefined exactly when x is absent");
});

test("verif #10053: nullUnder objects yield an ite object without a stale null tag", () => {
  const p = probe("maybeNullObj", (ctx) => ({
    o: {
      kind: "obj",
      fields: new Map([["tag", { kind: "str", t: ctx.String.val("s") }]]),
      nullUnder: ctx.Bool.const("n"),
    } as SymVal,
    fallback: {
      kind: "obj",
      fields: new Map([["tag", { kind: "str", t: ctx.String.val("f") }]]),
    } as SymVal,
  }));
  assertNoDegradations(p.degradations, "maybe-null object");
  assert.equal(p.ret?.kind, "obj");
  assert.equal(p.ret?.nullUnder, undefined, "?? with a present fallback object is never null");
  const tag = p.ret?.fields?.get("tag") as TaggedVal | undefined;
  assert.equal(tag?.kind, "str");
  assert.equal(tag?.t?.op, "ite", "object fields merge under the missing condition");
  assert.equal(tag?.t?.kids?.[1]?.c, "f", "missing branch is the fallback field");
  assert.equal(tag?.t?.kids?.[2]?.c, "s", "present branch is the original field");
});
