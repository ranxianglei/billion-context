/**
 * #10117 — verif translator String startsWith/endsWith/includes ignore the
 * position / endPosition argument.
 *
 * The translator dropped the second argument, so `"abc".startsWith("b", 1)`
 * folded to false (real JS: true). Real JS applies ToIntegerOrInfinity to the
 * position, clamps it into [0, length] (no negative wrap-around), and treats
 * absent/undefined as the default (0 for startsWith/includes, length for
 * endsWith).
 *
 * Solver-free: direct translateFunction probes over the fixture.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const fixture = resolve(import.meta.dirname, "fixtures/verif-string-match-pos.ts");

type BoolTerm = { c?: boolean; toString(): string };
type ParamFactory = (ctx: ReturnType<typeof newCtx>) => Record<string, SymVal>;

function probe(fn: string, makeParams: ParamFactory = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file: fixture, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, degradations };
}

function boolConst(fn: string, makeParams: ParamFactory = () => ({})): boolean {
  const { r, degradations } = probe(fn, makeParams);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.equal(r.ret?.kind, "bool", `${fn} returns a bool`);
  const t = (r.ret as { kind: "bool"; t: BoolTerm }).t;
  assert.equal(typeof t.c, "boolean", `${fn} folds to a boolean constant`);
  return t.c as boolean;
}

function boolTerm(fn: string, makeParams: ParamFactory): BoolTerm {
  const { r, degradations } = probe(fn, makeParams);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.equal(r.ret?.kind, "bool", `${fn} returns a bool`);
  return (r.ret as { kind: "bool"; t: BoolTerm }).t;
}

type PosSpec =
  | { kind: "num"; v: number }
  | { kind: "null" }
  | { kind: "bool"; v: boolean }
  | { kind: "str"; v: string };

function posVal(ctx: ReturnType<typeof newCtx>, p: PosSpec): SymVal {
  switch (p.kind) {
    case "num": return { kind: "num", t: ctx.Real.val(p.v) };
    case "null": return { kind: "null" };
    case "bool": return { kind: "bool", t: ctx.Bool.val(p.v) };
    case "str": return { kind: "str", t: ctx.String.val(p.v) };
  }
}

function posJs(p: PosSpec): unknown {
  switch (p.kind) {
    case "num": return p.v;
    case "null": return null;
    case "bool": return p.v;
    case "str": return p.v;
  }
}

function params3(s: string, a: string, p: PosSpec): ParamFactory {
  return (ctx) => ({
    s: { kind: "str", t: ctx.String.val(s) },
    a: { kind: "str", t: ctx.String.val(a) },
    pos: posVal(ctx, p),
    end: posVal(ctx, p),
  });
}

function params2(s: string, a: string): ParamFactory {
  return (ctx) => ({
    s: { kind: "str", t: ctx.String.val(s) },
    a: { kind: "str", t: ctx.String.val(a) },
  });
}

test("verif #10117: literal startsWith/endsWith/includes honor position", () => {
  assert.equal(boolConst("literalStartsWithShifted"), true, '"abc".startsWith("b", 1) is true');
  assert.equal(boolConst("literalStartsWithShiftedMiss"), false, '"abc".startsWith("a", 1) is false');
  assert.equal(boolConst("literalEndsWithWindow"), true, '"abc".endsWith("b", 2) is true');
  assert.equal(boolConst("literalEndsWithWindowMiss"), false, '"abc".endsWith("c", 2) is false');
  assert.equal(boolConst("literalIncludesShifted"), false, '"abc".includes("b", 2) is false');
  assert.equal(boolConst("literalIncludesShiftedHit"), true, '"abc".includes("b", 1) is true');
  assert.equal(boolConst("literalNegativePos"), true, '"abc".startsWith("a", -5) clamps to 0');
  assert.equal(boolConst("literalEndsWithNegative"), false, '"abc".endsWith("a", -1) clamps endPosition to 0');
  assert.equal(boolConst("literalUndefinedStartsWith"), false, "undefined position defaults to 0");
  assert.equal(boolConst("literalUndefinedEndsWith"), true, "undefined endPosition defaults to length");
  assert.equal(boolConst("literalUndefinedIncludes"), true, "undefined position defaults to 0");
});

test("verif #10117: startsWith position matches real JS (negative/NaN/Infinity/coercion)", () => {
  const cases: { s: string; a: string; pos: PosSpec }[] = [
    { s: "abc", a: "b", pos: { kind: "num", v: 1 } },
    { s: "abc", a: "a", pos: { kind: "num", v: 1 } },
    { s: "abc", a: "b", pos: { kind: "num", v: 1.9 } },
    { s: "abc", a: "a", pos: { kind: "num", v: 1.9 } },
    { s: "abc", a: "a", pos: { kind: "num", v: -5 } },
    { s: "abc", a: "b", pos: { kind: "num", v: -5 } },
    { s: "abc", a: "a", pos: { kind: "num", v: 99 } },
    { s: "abc", a: "", pos: { kind: "num", v: 99 } },
    { s: "abc", a: "a", pos: { kind: "num", v: Infinity } },
    { s: "abc", a: "", pos: { kind: "num", v: Infinity } },
    { s: "abc", a: "a", pos: { kind: "num", v: -Infinity } },
    { s: "abc", a: "a", pos: { kind: "num", v: NaN } },
    { s: "abc", a: "b", pos: { kind: "num", v: NaN } },
    { s: "abc", a: "a", pos: { kind: "null" } },
    { s: "abc", a: "b", pos: { kind: "bool", v: true } },
    { s: "abc", a: "b", pos: { kind: "str", v: "1" } },
  ];
  for (const c of cases) {
    const expected = c.s.startsWith(c.a, posJs(c.pos) as number);
    const got = boolConst("startsWithPos", params3(c.s, c.a, c.pos));
    assert.equal(got, expected, `startsWith(${JSON.stringify(c.a)}, ${String(posJs(c.pos))}) on "${c.s}"`);
  }
});

test("verif #10117: endsWith endPosition matches real JS", () => {
  const cases: { s: string; a: string; pos: PosSpec }[] = [
    { s: "abc", a: "b", pos: { kind: "num", v: 2 } },
    { s: "abc", a: "c", pos: { kind: "num", v: 2 } },
    { s: "abc", a: "ab", pos: { kind: "num", v: 2 } },
    { s: "abc", a: "a", pos: { kind: "num", v: 1 } },
    { s: "abc", a: "b", pos: { kind: "num", v: 1.9 } },
    { s: "abc", a: "c", pos: { kind: "num", v: 99 } },
    { s: "abc", a: "c", pos: { kind: "num", v: Infinity } },
    { s: "abc", a: "c", pos: { kind: "num", v: -1 } },
    { s: "abc", a: "", pos: { kind: "num", v: -1 } },
    { s: "abc", a: "c", pos: { kind: "num", v: NaN } },
    { s: "abc", a: "", pos: { kind: "num", v: NaN } },
    { s: "abc", a: "c", pos: { kind: "null" } },
    { s: "abc", a: "", pos: { kind: "null" } },
    { s: "abc", a: "b", pos: { kind: "str", v: "2" } },
  ];
  for (const c of cases) {
    const expected = c.s.endsWith(c.a, posJs(c.pos) as number);
    const got = boolConst("endsWithPos", params3(c.s, c.a, c.pos));
    assert.equal(got, expected, `endsWith(${JSON.stringify(c.a)}, ${String(posJs(c.pos))}) on "${c.s}"`);
  }
});

test("verif #10117: includes position matches real JS", () => {
  const cases: { s: string; a: string; pos: PosSpec }[] = [
    { s: "abc", a: "b", pos: { kind: "num", v: 1 } },
    { s: "abc", a: "b", pos: { kind: "num", v: 2 } },
    { s: "abc", a: "a", pos: { kind: "num", v: 1.9 } },
    { s: "abc", a: "a", pos: { kind: "num", v: -3 } },
    { s: "abc", a: "a", pos: { kind: "num", v: Infinity } },
    { s: "abc", a: "", pos: { kind: "num", v: Infinity } },
    { s: "abc", a: "b", pos: { kind: "num", v: NaN } },
    { s: "abc", a: "a", pos: { kind: "num", v: NaN } },
    { s: "abc", a: "a", pos: { kind: "null" } },
    { s: "abc", a: "b", pos: { kind: "str", v: "1" } },
  ];
  for (const c of cases) {
    const expected = c.s.includes(c.a, posJs(c.pos) as number);
    const got = boolConst("includesPos", params3(c.s, c.a, c.pos));
    assert.equal(got, expected, `includes(${JSON.stringify(c.a)}, ${String(posJs(c.pos))}) on "${c.s}"`);
  }
});

test("verif #10117: no-argument forms are unchanged", () => {
  assert.equal(boolConst("startsWithNoArg", params2("abc", "ab")), true);
  assert.equal(boolConst("startsWithNoArg", params2("ab", "abc")), false);
  assert.equal(boolConst("endsWithNoArg", params2("abc", "bc")), true);
  assert.equal(boolConst("endsWithNoArg", params2("abc", "ab")), false);
  assert.equal(boolConst("includesNoArg", params2("abc", "b")), true);
  assert.equal(boolConst("includesNoArg", params2("abc", "z")), false);

  const sym = (fn: string) => boolTerm(fn, (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
    a: { kind: "str", t: ctx.String.val("a") },
  }));
  assert.equal(String(sym("startsWithNoArg")), '(str.prefixof "a" s)', "no-arg startsWith keeps prefixOf form");
  assert.equal(String(sym("endsWithNoArg")), '(str.suffixof "a" s)', "no-arg endsWith keeps suffixOf form");
  assert.equal(String(sym("includesNoArg")), '(str.contains s "a")', "no-arg includes keeps contains form");
});

test("verif #10117: symbolic position is modeled symbolically (never folded to a constant)", () => {
  const symbolicPos = (param: string): ParamFactory => (ctx) => ({
    s: { kind: "str", t: ctx.String.val("abc") },
    a: { kind: "str", t: ctx.String.val("b") },
    pos: { kind: "num", t: ctx.Real.const(param) },
    end: { kind: "num", t: ctx.Real.const(param) },
  });

  const sw = boolTerm("startsWithPos", symbolicPos("pos"));
  assert.equal(sw.c, undefined, "symbolic position must not fold startsWith");
  assert.ok(String(sw).includes("str.substr"), "startsWith with position extracts from start");
  assert.ok(String(sw).includes("ite"), "symbolic position clamps via ITE");

  const ew = boolTerm("endsWithPos", symbolicPos("end"));
  assert.equal(ew.c, undefined, "symbolic endPosition must not fold endsWith");
  assert.ok(String(ew).includes("str.substr"), "endsWith with endPosition extracts the window");
  assert.ok(String(ew).includes("ite"), "symbolic endPosition clamps via ITE");

  const inc = boolTerm("includesPos", symbolicPos("pos"));
  assert.equal(inc.c, undefined, "symbolic position must not fold includes");
  assert.ok(String(inc).includes("str.substr"), "includes with position extracts the tail");
  assert.ok(String(inc).includes("str.contains"), "includes checks the extracted tail");

  const symRecv = boolTerm("startsWithPos", (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
    a: { kind: "str", t: ctx.String.val("b") },
    pos: { kind: "num", t: ctx.Real.const("pos") },
    end: { kind: "num", t: ctx.Real.const("pos") },
  }));
  assert.equal(symRecv.c, undefined, "symbolic receiver + symbolic position stays symbolic");
  assert.ok(String(symRecv).includes("str.len"), "symbolic receiver length enters the clamp");
});

test("verif #10117: unsupported position shapes degrade loudly", () => {
  for (const [fn, needle] of [
    ["startsWithPos", "startsWith"],
    ["endsWithPos", "endsWith"],
    ["includesPos", "includes"],
  ] as const) {
    const { r, degradations } = probe(fn, (ctx) => ({
      s: { kind: "str", t: ctx.String.val("abc") },
      a: { kind: "str", t: ctx.String.val("b") },
      pos: { kind: "any" },
      end: { kind: "any" },
    }));
    assert.equal(r.ret?.kind, "any", `${fn} with unknown position degrades to any`);
    assert.ok(degradations.some((d) => d.includes(needle)), `${fn} degradation names ${needle} (got: ${degradations.join("; ")})`);
  }
});
