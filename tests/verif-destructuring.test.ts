/**
 * #10123 — verif symbolizer binding-pattern semantics.
 *
 * Object destructuring used to accept only plain identifier elements: defaults
 * (`const {a = 7} = {}`) silently yielded undefined, rest (`const {a, ...rest}`)
 * read a property literally named `rest` (dropping every remaining key), and
 * nested patterns (`const {a: {b}}`) bound nothing at all so later use threw
 * "unbound identifier". Exact JS semantics must hold for object/array binding
 * patterns — defaults apply on undefined only, rest carries the remaining own
 * enumerable keys, nested patterns recurse — and shapes that cannot be modeled
 * exactly (computed keys, non-object sources) must degrade loudly rather than
 * return a silent wrong value.
 *
 * Solver-free: only translateFunction probes + term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import {
  plainDestructure,
  renamedSimple,
  defaultPresent,
  defaultMissing,
  defaultUndefined,
  defaultNull,
  renamedDefault,
  defaultAndRest,
  restExcludesKeys,
  nestedDefaultRest,
  arrayNested,
  forOfDestructuring,
  degradeComputedKey,
  degradeComputedWithRest,
  degradeNonObject,
  conditionalDefault,
} from "./fixtures/verif-destructuring.js";

const file = resolve(import.meta.dirname, "fixtures/verif-destructuring.ts");

type Node = { c?: number | string | boolean; toString(): string };
type Ctx = ReturnType<typeof newCtx>;

function probe(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  return { ret: r.ret, degradations: r.degradations.filter((d) => !d.startsWith("template")) };
}

function constNum(fn: string): number {
  const { ret, degradations } = probe(fn);
  assert.deepEqual(degradations, [], `${fn}: no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(ret && ret.kind === "num", `${fn}: returns a numeric term`);
  const t = (ret as { kind: "num"; t: Node }).t;
  assert.equal(typeof t.c, "number", `${fn}: folds to a numeric constant (got ${String(t)})`);
  return t.c as number;
}

function assertDegraded(fn: string, needle: string): void {
  const { ret, degradations } = probe(fn);
  assert.ok(
    degradations.some((d) => d.includes(needle)),
    `${fn}: expected degradation containing ${JSON.stringify(needle)} (got: ${degradations.join("; ") || "none"})`,
  );
  assert.ok(ret && ret.kind === "any", `${fn}: degraded binding yields no trusted value (got kind ${ret?.kind})`);
}

test("verif #10123: plain and renamed object destructuring still fold exactly", () => {
  assert.equal(constNum("plainDestructure"), 10);
  assert.equal(constNum("renamedSimple"), 8);
});

test("verif #10123: property defaults apply on missing/undefined, not on present/null", () => {
  assert.equal(constNum("defaultPresent"), 3, "present value wins over default");
  assert.equal(constNum("defaultMissing"), 7, "missing property takes the default");
  assert.equal(constNum("defaultUndefined"), 7, "explicit undefined takes the default");
  assert.equal(constNum("defaultNull"), 1, "null must NOT take the default");
  assert.equal(constNum("renamedDefault"), 9, "renamed binding default applies");
});

test("verif #10123: object rest carries remaining keys and excludes destructured ones", () => {
  assert.equal(constNum("defaultAndRest"), 9);
  assert.equal(constNum("restExcludesKeys"), 23);
});

test("verif #10123: nested object/array patterns recurse with defaults and rest", () => {
  assert.equal(constNum("nestedDefaultRest"), 9);
  assert.equal(constNum("arrayNested"), 12);
});

test("verif #10123: for-of destructuring applies the same binding semantics", () => {
  assert.equal(constNum("forOfDestructuring"), 10);
});

test("verif #10123: computed keys degrade loudly and never yield a silent wrong value", () => {
  assertDegraded("degradeComputedKey", "destructuring computed property name");
  const withRest = probe("degradeComputedWithRest");
  assert.ok(
    withRest.degradations.some((d) => d.includes("destructuring computed property name")),
    `computed key degradation expected (got: ${withRest.degradations.join("; ") || "none"})`,
  );
  assert.ok(
    withRest.degradations.some((d) => d.includes("object rest after unmodelable binding")),
    `rest degradation expected (got: ${withRest.degradations.join("; ") || "none"})`,
  );
  assert.ok(withRest.ret && withRest.ret.kind === "any", "unmodeled rest binding yields no trusted value");
});

test("verif #10123: destructuring a non-object source degrades loudly", () => {
  assertDegraded("degradeNonObject", "object destructuring of num");
});

test("verif #10123: conditional property default strips the undefined tag without external helpers", () => {
  const sym = probe("conditionalDefault", (ctx) => ({ c: { kind: "bool", t: ctx.Bool.const("c") } }));
  assert.deepEqual(sym.degradations, [], `symbolic conditional default degrades (got: ${sym.degradations.join("; ")})`);
  assert.ok(sym.ret && sym.ret.kind === "num", "conditional default stays a numeric term");
  assert.equal((sym.ret as { kind: "num"; t: Node }).t.c, undefined, "symbolic guard must not fold to a constant");
  const on = probe("conditionalDefault", (ctx) => ({ c: { kind: "bool", t: ctx.Bool.val(true) } }));
  assert.equal((on.ret as { kind: "num"; t: Node }).t.c, 1, "c = true: present property wins");
  const off = probe("conditionalDefault", (ctx) => ({ c: { kind: "bool", t: ctx.Bool.val(false) } }));
  assert.equal((off.ret as { kind: "num"; t: Node }).t.c, 7, "c = false: missing property takes the default");
});

test("verif #10123: fixture exports are callable real functions (replay control)", () => {
  assert.equal(plainDestructure(), 10);
  assert.equal(renamedSimple(), 8);
  assert.equal(defaultPresent(), 3);
  assert.equal(defaultMissing(), 7);
  assert.equal(defaultUndefined(), 7);
  assert.equal(defaultNull(), 1);
  assert.equal(renamedDefault(), 9);
  assert.equal(defaultAndRest(), 9);
  assert.equal(restExcludesKeys(), 23);
  assert.equal(nestedDefaultRest(), 9);
  assert.equal(arrayNested(), 12);
  assert.equal(forOfDestructuring(), 10);
  assert.equal(conditionalDefault(true), 1);
  assert.equal(conditionalDefault(false), 7);
});
