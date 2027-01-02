/**
 * #10188 — verif valEq ignores conditional undefined/null presence tags.
 *
 * `valEq` compared only the payload kind of two values, ignoring the
 * undefUnder/nullUnder tags that mark a value as conditionally
 * undefined/null (Map.get miss arms, strict branch merges). The repro shape:
 * a conditional-missing Map.get result stored into an array, then
 * includes/indexOf(undefined) folded to false because the element's kind was
 * `num`. Equality must honor the presence tags (strict / SameValueZero:
 * undefined and null stay distinct) and degrade LOUDLY for shapes the tags
 * cannot model exactly.
 *
 * Solver-free: direct translateFunction probes + JS oracle comparison.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import {
  mapGetMissIncludesUndefined,
  mapGetMissIndexOfUndefined,
  mapGetHitIncludesValue,
  mapGetHitIndexOfValue,
  maybeUndefIncludesUndefined,
  maybeUndefIncludesValue,
  maybeUndefIncludesNumber,
  maybeNullIncludesNull,
  maybeNullIncludesUndefined,
  maybeNullIncludesValue,
  taggedObjectIncludesObject,
  maybeUndefPairIncludes,
  maybeNullPairIncludes,
  crossKindPairIncludes,
  taggedSelfIncludes,
  mapGetPairIncludes,
} from "./fixtures/verif-val-eq-nullish.js";

const file = resolve(import.meta.dirname, "fixtures/verif-val-eq-nullish.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { c?: number | string | boolean; op?: string; kids?: readonly Node[]; toString(): string };

function probe(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { ctx, ret: r.ret, degradations };
}

function boolConst(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal>, expected: boolean, label: string): void {
  const { ret, degradations } = probe(fn, makeParams);
  assert.deepEqual(degradations, [], `${label}: no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(ret && ret.kind === "bool", `${label}: boolean result`);
  const t = (ret as { kind: "bool"; t: Node }).t;
  assert.equal(t.c, expected, `${label}: expected ${String(expected)} (got ${String(t)})`);
}

function numConst(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal>, expected: number, label: string): void {
  const { ret, degradations } = probe(fn, makeParams);
  assert.deepEqual(degradations, [], `${label}: no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(ret && ret.kind === "num", `${label}: numeric result`);
  const t = (ret as { kind: "num"; t: Node }).t;
  assert.equal(t.c, expected, `${label}: expected ${String(expected)} (got ${String(t)})`);
}

const keyConst = (k: string) => (ctx: Ctx): Record<string, SymVal> => ({ k: { kind: "str", t: ctx.String.val(k) } });
const keySymbolic = (ctx: Ctx): Record<string, SymVal> => ({ k: { kind: "str", t: ctx.String.const("K") } });

test("verif #10188: JS oracle for the Map.get miss repro shape", () => {
  assert.equal(mapGetMissIncludesUndefined("a"), false);
  assert.equal(mapGetMissIncludesUndefined("b"), true);
  assert.equal(mapGetMissIndexOfUndefined("a"), -1);
  assert.equal(mapGetMissIndexOfUndefined("b"), 0);
  assert.equal(mapGetHitIncludesValue("a"), true);
  assert.equal(mapGetHitIncludesValue("b"), false);
  assert.equal(mapGetHitIndexOfValue("a"), 0);
  assert.equal(mapGetHitIndexOfValue("b"), -1);
});

test("verif #10188: Map.get miss result in an array matches includes/indexOf(undefined)", () => {
  boolConst("mapGetMissIncludesUndefined", keyConst("a"), false, "hit key includes(undefined)");
  boolConst("mapGetMissIncludesUndefined", keyConst("b"), true, "miss key includes(undefined)");
  numConst("mapGetMissIndexOfUndefined", keyConst("a"), -1, "hit key indexOf(undefined)");
  numConst("mapGetMissIndexOfUndefined", keyConst("b"), 0, "miss key indexOf(undefined)");
});

test("verif #10188: negative — a present element must not match its nullish absence", () => {
  boolConst("mapGetHitIncludesValue", keyConst("a"), true, "hit key includes(1)");
  boolConst("mapGetHitIncludesValue", keyConst("b"), false, "miss key includes(1)");
  numConst("mapGetHitIndexOfValue", keyConst("a"), 0, "hit key indexOf(1)");
  numConst("mapGetHitIndexOfValue", keyConst("b"), -1, "miss key indexOf(1)");
});

test("verif #10188: symbolic Map key keeps includes(undefined) symbolic and key-dependent", () => {
  const { ret, degradations } = probe("mapGetMissIncludesUndefined", keySymbolic);
  assert.deepEqual(degradations, [], `no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(ret && ret.kind === "bool", "boolean result");
  const t = (ret as { kind: "bool"; t: Node }).t;
  assert.equal(t.c, undefined, `symbolic key must not fold (got ${String(t)})`);
  assert.match(String(t), /K/, `result must depend on the symbolic key (got ${String(t)})`);
});

test("verif #10188: undefUnder parameter matches undefined only when absent", () => {
  const withU = (u: boolean) => (ctx: Ctx) => ({
    x: { kind: "str", t: ctx.String.val("s"), undefUnder: ctx.Bool.val(u) } as SymVal,
  });
  boolConst("maybeUndefIncludesUndefined", withU(true), maybeUndefIncludesUndefined(undefined), "u=true includes(undefined)");
  boolConst("maybeUndefIncludesUndefined", withU(false), maybeUndefIncludesUndefined("s"), "u=false includes(undefined)");
  boolConst("maybeUndefIncludesValue", withU(true), maybeUndefIncludesValue(undefined), "u=true includes('s')");
  boolConst("maybeUndefIncludesValue", withU(false), maybeUndefIncludesValue("s"), "u=false includes('s')");
  boolConst("maybeUndefIncludesNumber", withU(true), maybeUndefIncludesNumber(undefined), "u=true includes(1)");
  boolConst("maybeUndefIncludesNumber", withU(false), maybeUndefIncludesNumber("s"), "u=false includes(1)");
});

test("verif #10188: nullUnder parameter matches null only when absent (distinct from undefined)", () => {
  const withN = (n: boolean) => (ctx: Ctx) => ({
    x: { kind: "str", t: ctx.String.val("s"), nullUnder: ctx.Bool.val(n) } as SymVal,
  });
  boolConst("maybeNullIncludesNull", withN(true), maybeNullIncludesNull(null), "n=true includes(null)");
  boolConst("maybeNullIncludesNull", withN(false), maybeNullIncludesNull("s"), "n=false includes(null)");
  boolConst("maybeNullIncludesUndefined", withN(true), maybeNullIncludesUndefined(null), "n=true includes(undefined)");
  boolConst("maybeNullIncludesUndefined", withN(false), maybeNullIncludesUndefined("s"), "n=false includes(undefined)");
  boolConst("maybeNullIncludesValue", withN(true), maybeNullIncludesValue(null), "n=true includes('s')");
  boolConst("maybeNullIncludesValue", withN(false), maybeNullIncludesValue("s"), "n=false includes('s')");
});

test("verif #10188: symbolic presence tags stay symbolic, not folded", () => {
  const maybeUndef = probe("maybeUndefIncludesUndefined", (ctx) => ({
    x: { kind: "str", t: ctx.String.val("s"), undefUnder: ctx.Bool.const("u") } as SymVal,
  }));
  assert.deepEqual(maybeUndef.degradations, []);
  assert.ok(maybeUndef.ret && maybeUndef.ret.kind === "bool");
  const tu = (maybeUndef.ret as { kind: "bool"; t: Node }).t;
  assert.equal(tu.c, undefined, `symbolic tag must not fold (got ${String(tu)})`);
  assert.equal(String(tu), "u", "includes(undefined) is exactly the undefUnder tag");

  const maybeNull = probe("maybeNullIncludesValue", (ctx) => ({
    x: { kind: "str", t: ctx.String.val("s"), nullUnder: ctx.Bool.const("n") } as SymVal,
  }));
  assert.deepEqual(maybeNull.degradations, []);
  assert.ok(maybeNull.ret && maybeNull.ret.kind === "bool");
  const tn = (maybeNull.ret as { kind: "bool"; t: Node }).t;
  assert.equal(tn.c, undefined, `symbolic tag must not fold (got ${String(tn)})`);
  assert.equal(String(tn), "(not n)", "includes('s') requires the payload to be present");
});

test("verif #10188: unmodelable tagged object equality yields any (not folded)", () => {
  const { ret } = probe("taggedObjectIncludesObject", (ctx) => ({
    x: {
      kind: "obj",
      fields: new Map([["tag", { kind: "str", t: ctx.String.val("s") }]]),
      nullUnder: ctx.Bool.const("n"),
    } as SymVal,
    y: { kind: "obj", fields: new Map([["tag", { kind: "str", t: ctx.String.val("s") }]]) } as SymVal,
  }));
  assert.equal(ret?.kind, "any", "degraded equality yields an any result instead of a folded boolean");
  assert.equal(taggedObjectIncludesObject(null, { tag: "s" }), false);
  assert.equal(taggedObjectIncludesObject({ tag: "s" }, { tag: "s" }), false);
});

test("verif #10188: both tagged operands — the both-nullish arm matches (exhaustive JS oracle)", () => {
  const pair = (xv: string, xTag: string, u: boolean, yv: string, yTag: string, v: boolean) => (ctx: Ctx) => ({
    x: { kind: "str", t: ctx.String.val(xv), [xTag]: ctx.Bool.val(u) } as unknown as SymVal,
    y: { kind: "str", t: ctx.String.val(yv), [yTag]: ctx.Bool.val(v) } as unknown as SymVal,
  });
  for (const [u, v] of [[true, true], [true, false], [false, true], [false, false]] as const) {
    const xs = u ? undefined : "s";
    const ys = v ? undefined : "s";
    boolConst("maybeUndefPairIncludes", pair("s", "undefUnder", u, "s", "undefUnder", v),
      maybeUndefPairIncludes(xs, ys), `undef pair u=${u},v=${v} equal payloads`);
    const yt = v ? undefined : "t";
    boolConst("maybeUndefPairIncludes", pair("s", "undefUnder", u, "t", "undefUnder", v),
      maybeUndefPairIncludes(xs, yt), `undef pair u=${u},v=${v} differing payloads`);
    const xn = u ? null : "s";
    const yn = v ? null : "s";
    boolConst("maybeNullPairIncludes", pair("s", "nullUnder", u, "s", "nullUnder", v),
      maybeNullPairIncludes(xn, yn), `null pair n=${u},m=${v} equal payloads`);
    const ynt = v ? null : "t";
    boolConst("maybeNullPairIncludes", pair("s", "nullUnder", u, "t", "nullUnder", v),
      maybeNullPairIncludes(xn, ynt), `null pair n=${u},m=${v} differing payloads`);
  }
});

test("verif #10188: cross-kind tagged pair equals only when both are the same nullish literal", () => {
  const cross = (u: boolean, v: boolean) => (ctx: Ctx): Record<string, SymVal> => ({
    x: { kind: "str", t: ctx.String.val("s"), undefUnder: ctx.Bool.val(u) },
    y: { kind: "num", t: ctx.Real.val(1), undefUnder: ctx.Bool.val(v) },
  });
  for (const [u, v] of [[true, true], [true, false], [false, true], [false, false]] as const) {
    const xs = u ? undefined : "s";
    const ys = v ? undefined : 1;
    boolConst("crossKindPairIncludes", cross(u, v), crossKindPairIncludes(xs, ys), `cross-kind u=${u},v=${v}`);
  }
  const sym = probe("crossKindPairIncludes", (ctx) => ({
    x: { kind: "str", t: ctx.String.val("s"), undefUnder: ctx.Bool.const("u") } as SymVal,
    y: { kind: "num", t: ctx.Real.val(1), undefUnder: ctx.Bool.const("v") } as SymVal,
  }));
  assert.deepEqual(sym.degradations, []);
  assert.ok(sym.ret && sym.ret.kind === "bool");
  assert.equal(String((sym.ret as { kind: "bool"; t: Node }).t), "(and u v)",
    "cross-kind tagged equality is exactly both-undefined");
});

test("verif #10188: symbolic tagged pair keeps the both-absent disjunct", () => {
  const sym = probe("maybeUndefPairIncludes", (ctx) => ({
    x: { kind: "str", t: ctx.String.val("s"), undefUnder: ctx.Bool.const("u") } as SymVal,
    y: { kind: "str", t: ctx.String.val("s"), undefUnder: ctx.Bool.const("v") } as SymVal,
  }));
  assert.deepEqual(sym.degradations, []);
  assert.ok(sym.ret && sym.ret.kind === "bool");
  assert.equal(String((sym.ret as { kind: "bool"; t: Node }).t), "(or (and u v) (and (not u) (not v)))",
    "equal payloads: both absent or both present");
});

test("verif #10188: self-inclusion of a tagged value folds true", () => {
  assert.equal(taggedSelfIncludes("a"), true);
  assert.equal(taggedSelfIncludes("b"), true);
  boolConst("taggedSelfIncludes", (ctx) => ({ c: { kind: "str", t: ctx.String.const("C") } }), true,
    "[x].includes(x) with x = cond ? undefined : 's'");
});

test("verif #10188: Map.get pair — both keys missing matches through includes", () => {
  const k = (k1: string, k2: string) => (ctx: Ctx): Record<string, SymVal> => ({
    k1: { kind: "str", t: ctx.String.val(k1) },
    k2: { kind: "str", t: ctx.String.val(k2) },
  });
  for (const [k1, k2] of [["a", "a"], ["z", "z"], ["a", "z"], ["z", "a"]] as const) {
    boolConst("mapGetPairIncludes", k(k1, k2), mapGetPairIncludes(k1, k2), `k1=${k1},k2=${k2}`);
  }
  const sym = probe("mapGetPairIncludes", (ctx) => ({
    k1: { kind: "str", t: ctx.String.const("K1") } as SymVal,
    k2: { kind: "str", t: ctx.String.const("K2") } as SymVal,
  }));
  assert.deepEqual(sym.degradations, []);
  assert.ok(sym.ret && sym.ret.kind === "bool");
  const t = (sym.ret as { kind: "bool"; t: Node }).t;
  assert.equal(t.c, undefined, `symbolic keys must not fold (got ${String(t)})`);
  assert.match(String(t), /K1/);
  assert.match(String(t), /K2/);
});
