/**
 * #10114 — silent `any` degradations must be recorded.
 *
 * Every construct the translator cannot model must return `{ kind: "any" }`
 * WITH a degradation record (never a silent any with degradations []).
 * Exact supported paths must stay degradation-free.
 *
 * Solver-free: translateFunction probes only.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx, type Context } from "../verif/terms.js";
import * as fixture from "./fixtures/verif-degrade-recording.js";

const file = resolve(import.meta.dirname, "fixtures/verif-degrade-recording.ts");

type Params = (ctx: Context) => Record<string, SymVal>;

function probe(fn: string, params: Params = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  return { r, degradations: r.degradations };
}

const symbolicStr: Params = (ctx) => ({ s: { kind: "str", t: ctx.String.const("s") } });
const symbolicStrNumIndex: Params = (ctx) => ({
  s: { kind: "str", t: ctx.String.const("s") },
  i: { kind: "num", t: ctx.Real.const("i") },
});
const nestedArrParams: Params = (ctx) => {
  const elem: SymVal = { kind: "num", t: ctx.Real.val(1) };
  const inner: SymVal = { kind: "arr", elems: [elem], len: ctx.Real.val(1) };
  const outer: SymVal = { kind: "arr", elems: [inner], len: ctx.Real.val(1) };
  return { arrs: outer };
};
const nestedObjParams: Params = (ctx) => {
  const elem: SymVal = { kind: "num", t: ctx.Real.val(1) };
  const inner: SymVal = { kind: "arr", elems: [elem], len: ctx.Real.val(1) };
  return { obj: { kind: "obj", fields: new Map([["arr", inner]]) } };
};

test("verif #10114: silent any constructs record degradations", () => {
  const cases: [string, string, Params][] = [
    ["splitCommaFirst", "split", () => ({})],
    ["stringOfNull", "String", () => ({})],
    ["numberEmpty", "Number", () => ({})],
    ["indexStringByVar", "element access", symbolicStrNumIndex],
    ["charAtSymbolic", "charAt", symbolicStr],
    ["replaceRegexSymbolic", "replace", symbolicStr],
  ];
  for (const [fn, marker, params] of cases) {
    const { r, degradations } = probe(fn, params);
    assert.equal(r.ret?.kind, "any", `${fn} yields an opaque value`);
    assert.ok(degradations.length > 0, `${fn} must record a degradation`);
    assert.ok(
      degradations.some((d) => d.includes(marker)),
      `${fn} degradation names ${marker} (got: ${degradations.join("; ") || "none"})`,
    );
  }
});

test("verif #10114: rebindArray chain degradations are recorded", () => {
  const nonObj = probe("rebindNonObjChain", nestedArrParams);
  assert.equal(nonObj.r.ret?.kind, "arr", "rebindNonObjChain still returns the array");
  assert.ok(
    nonObj.degradations.some((d) => d.includes("rebind") && d.includes("non-object parent")),
    `rebindNonObjChain degradation (got: ${nonObj.degradations.join("; ") || "none"})`,
  );
  const elemMiddle = probe("rebindElementMiddle", nestedObjParams);
  assert.equal(elemMiddle.r.ret?.kind, "arr", "rebindElementMiddle still returns the array");
  assert.ok(
    elemMiddle.degradations.some((d) => d.includes("rebind") && d.includes("element-middle")),
    `rebindElementMiddle degradation (got: ${elemMiddle.degradations.join("; ") || "none"})`,
  );
});

test("verif #10114: supported constant paths keep empty degradations and exact values", () => {
  const stringCases: [string, () => string][] = [
    ["splitEmptyConst", fixture.splitEmptyConst],
    ["stringConst", fixture.stringConst],
    ["charAtConst", fixture.charAtConst],
    ["sliceConst", fixture.sliceConst],
    ["templateConst", fixture.templateConst],
  ];
  for (const [fn, real] of stringCases) {
    const { r, degradations } = probe(fn);
    assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
    assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
    const t = (r.ret as { kind: "str"; t: { c?: string } }).t;
    assert.equal(t.c, real(), `${fn} folds to the exact constant`);
  }
  const numCases: [string, number][] = [
    ["numberConst", fixture.numberConst()],
    ["lengthConst", fixture.lengthConst()],
  ];
  for (const [fn, expected] of numCases) {
    const { r, degradations } = probe(fn);
    assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
    assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a number term`);
    assert.equal((r.ret as { kind: "num"; t: { c?: number } }).t.c, expected, `${fn} folds to the exact constant`);
  }
  {
    const { r, degradations } = probe("includesConst");
    assert.deepEqual(degradations, [], `no degradations expected for includesConst (got: ${degradations.join("; ")})`);
    assert.ok(r.ret && r.ret.kind === "bool", "includesConst returns a bool term");
    assert.equal((r.ret as { kind: "bool"; t: { c?: boolean } }).t.c, fixture.includesConst(), "includesConst folds to true");
  }
});
