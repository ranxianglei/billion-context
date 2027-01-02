/**
 * #10257 — verif translator String.prototype.split semantics.
 *
 * Baseline: reading `.length` of a split() result threw TranslationUnsupported
 * `member on any` and aborted translation. Constant split operands must fold
 * exactly like real Node JS (empty separator, empty receiver, limit, no-match
 * single-element array), non-constant operands must record a loud degradation,
 * and member access on a degraded `any` must degrade with a recorded
 * degradation instead of throwing.
 *
 * Solver-free: translateFunction probes + term constants against real JS.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx, type Context } from "../verif/terms.js";
import * as fixture from "./fixtures/verif-string-split.js";

const file = resolve(import.meta.dirname, "fixtures/verif-string-split.ts");
const SPLIT_DEG = "String.prototype.split with non-constant operand";

type Params = (ctx: Context) => Record<string, SymVal>;

function probe(fn: string, params: Params = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, degradations };
}

function constNumber(fn: string, params?: Params): number {
  const { r, degradations } = probe(fn, params);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a number term`);
  const t = (r.ret as { kind: "num"; t: { c?: number } }).t;
  assert.equal(typeof t.c, "number", `${fn} folds to a constant number`);
  return t.c as number;
}

function constString(fn: string, params?: Params): string {
  const { r, degradations } = probe(fn, params);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
  const t = (r.ret as { kind: "str"; t: { c?: string } }).t;
  assert.equal(typeof t.c, "string", `${fn} folds to a constant string`);
  return t.c as string;
}

function constParams(values: Record<string, string | number | undefined>): Params {
  return (ctx) => {
    const p: Record<string, SymVal> = {};
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) p[name] = { kind: "undef" };
      else if (typeof value === "number") p[name] = { kind: "num", t: ctx.Real.val(value) };
      else p[name] = { kind: "str", t: ctx.String.val(value) };
    }
    return p;
  };
}

const symbolicStr: Params = (ctx) => ({ s: { kind: "str", t: ctx.String.const("s") } });

test("verif #10257: constant split .length matches real JS", () => {
  const cases: [string, () => number][] = [
    ["splitCommaLength", fixture.splitCommaLength],
    ["splitTrailingEmptyLength", fixture.splitTrailingEmptyLength],
    ["splitLeadingEmptyLength", fixture.splitLeadingEmptyLength],
    ["splitDoubleSepLength", fixture.splitDoubleSepLength],
    ["splitEmptyReceiverLength", fixture.splitEmptyReceiverLength],
    ["splitEmptyReceiverEmptySepLength", fixture.splitEmptyReceiverEmptySepLength],
    ["splitCharsLength", fixture.splitCharsLength],
    ["splitNoMatchLength", fixture.splitNoMatchLength],
    ["splitNoArgsLength", fixture.splitNoArgsLength],
    ["splitUndefinedSepLength", fixture.splitUndefinedSepLength],
    ["splitLimitLength", fixture.splitLimitLength],
    ["splitLimitZeroLength", fixture.splitLimitZeroLength],
    ["splitLimitFractionLength", fixture.splitLimitFractionLength],
    ["splitNumberSepLength", fixture.splitNumberSepLength],
    ["splitNullSepLength", fixture.splitNullSepLength],
    ["splitRegexSepLength", fixture.splitRegexSepLength],
    ["splitRegexFlagsLength", fixture.splitRegexFlagsLength],
  ];
  for (const [fn, real] of cases) {
    assert.equal(constNumber(fn), real(), `${fn} must match real JS`);
  }
  assert.equal(constNumber("splitCommaLength"), 2);
  assert.equal(constNumber("splitEmptyReceiverEmptySepLength"), 0);
  assert.equal(constNumber("splitNoMatchLength"), 1);
  assert.equal(constNumber("splitLimitZeroLength"), 0);
});

test("verif #10257: constant split folds to an exact array (indexing)", () => {
  assert.equal(constString("splitIndexFirst"), "a");
  assert.equal(constString("splitIndexSecond"), "b");
  assert.equal(constString("splitIndexSecond"), fixture.splitIndexSecond());
});

test("verif #10257: constant receiver/separator/limit matrix matches real JS", () => {
  const receivers = ["", "abc", "a,b", "a,,b", "a,b,"];
  const seps = ["", ",", "x", "ab", "1", "null"];
  const limits: (number | undefined)[] = [undefined, 0, 1, 2, 3, 1.9, -1, Number.NaN, Infinity];
  for (const s of receivers) {
    for (const sep of seps) {
      for (const limit of limits) {
        const expected = fixture.splitConstReceiverConstArgs(s, sep, limit);
        assert.equal(
          constNumber("splitConstReceiverConstArgs", constParams({ s, sep, limit })),
          expected,
          `split(${JSON.stringify(s)}, ${JSON.stringify(sep)}, ${String(limit)}) must match real JS`,
        );
      }
    }
  }
});

test("verif #10257: constructor-carried RegExp separator degrades, never folds", () => {
  assert.equal(fixture.splitCtorRegexLength(), 2, "real JS splits on the literal /a/ pattern");
  const { r, degradations } = probe("splitCtorRegexLength");
  assert.equal(r.ret?.kind, "any", "ctor-carried RegExp is not folded to a constant");
  assert.ok(
    degradations.some((d) => d.includes(SPLIT_DEG)),
    `ctor-carried RegExp records "${SPLIT_DEG}" (got: ${degradations.join("; ") || "none"})`,
  );
  assert.equal(constNumber("splitRegexFlagsLength"), 4, "regex literal with flags still folds exactly");
  assert.equal(constNumber("splitRegexFlagsLength"), fixture.splitRegexFlagsLength());
});

test("verif #10257: symbolic split operands degrade loudly, never silently", () => {
  const recv = probe("splitSymbolicReceiverLength", symbolicStr);
  assert.equal(recv.r.ret?.kind, "any", "symbolic receiver split length yields an opaque value");
  assert.ok(
    recv.degradations.some((d) => d.includes(SPLIT_DEG)),
    `degradation records "${SPLIT_DEG}" (got: ${recv.degradations.join("; ") || "none"})`,
  );
  assert.ok(
    recv.degradations.some((d) => d.includes("member .length on any")),
    `member access on degraded any records a degradation (got: ${recv.degradations.join("; ") || "none"})`,
  );

  const sep = probe("splitSymbolicSeparatorLength", (ctx) => ({ sep: { kind: "str", t: ctx.String.const("sep") } }));
  assert.equal(sep.r.ret?.kind, "any", "symbolic separator yields an opaque value");
  assert.ok(
    sep.degradations.some((d) => d.includes(SPLIT_DEG)),
    `symbolic separator records "${SPLIT_DEG}" (got: ${sep.degradations.join("; ") || "none"})`,
  );

  const lim = probe("splitSymbolicLimitLength", (ctx) => ({ n: { kind: "num", t: ctx.Real.const("n") } }));
  assert.equal(lim.r.ret?.kind, "any", "symbolic limit yields an opaque value");
  assert.ok(
    lim.degradations.some((d) => d.includes(SPLIT_DEG)),
    `symbolic limit records "${SPLIT_DEG}" (got: ${lim.degradations.join("; ") || "none"})`,
  );
});

test("verif #10257: method call on degraded split result degrades instead of throwing", () => {
  const { r, degradations } = probe("splitSymbolicResultIndexOf", symbolicStr);
  assert.equal(r.ret?.kind, "any", "method call on degraded any yields an opaque value");
  assert.ok(
    degradations.some((d) => d.includes(SPLIT_DEG)),
    `split degradation present (got: ${degradations.join("; ") || "none"})`,
  );
  assert.ok(
    degradations.some((d) => d.includes("method .indexOf on any")),
    `method call on degraded any records a degradation (got: ${degradations.join("; ") || "none"})`,
  );
});
