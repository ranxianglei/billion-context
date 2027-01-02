/**
 * #10128 — verif translator String.prototype.lastIndexOf position semantics.
 *
 * The translator dropped the second argument, so `"abcabc".lastIndexOf("a", 2)`
 * folded to 3 (real JS: 0). Position now goes through ToNumber /
 * ToIntegerOrInfinity (omitted/undefined/NaN → +∞, negative clamps to 0,
 * past-end clamps to length) and folds exactly when receiver, search and
 * position are compile-time constants. A symbolic position stays symbolic and
 * degrades LOUDLY instead of silently folding the omitted-position result.
 *
 * Solver-free: translateFunction probes + constant/symbolic term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-string-lastindexof.ts");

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

function symbolicNumber(fn: string, makeParams: ParamFactory) {
  const r = probe(fn, makeParams);
  assert.equal(r.ret!.kind, "num", `${fn} returns a number term`);
  const t = (r.ret as { kind: "num"; t: Node }).t;
  assert.equal(typeof t.c, "undefined", `${fn} must stay symbolic, not fold to a constant`);
  return { r, t };
}

const paramsFromNumbers = (values: Record<string, number>): ParamFactory => (ctx) => {
  const params: Record<string, SymVal> = {};
  for (const [name, value] of Object.entries(values)) params[name] = { kind: "num", t: ctx.Real.val(value) };
  return params;
};

test("verif #10128: literal lastIndexOf folds with position semantics", () => {
  const expected: [string, number][] = [
    ["lastIndexOfOmitted", "abcabc".lastIndexOf("a")],
    ["lastIndexOfPos2", "abcabc".lastIndexOf("a", 2)],
    ["lastIndexOfPosZero", "abcabc".lastIndexOf("a", 0)],
    ["lastIndexOfPosThree", "abcabc".lastIndexOf("a", 3)],
    ["lastIndexOfPosPastEnd", "abcabc".lastIndexOf("a", 99)],
    ["lastIndexOfPosNegative", "abcabc".lastIndexOf("a", -5)],
    ["lastIndexOfPosDecimal", "abcabc".lastIndexOf("a", 2.9)],
    ["lastIndexOfPosUndefined", "abcabc".lastIndexOf("a", undefined)],
    ["lastIndexOfPosNull", "abcabc".lastIndexOf("a", null as unknown as number)],
    ["lastIndexOfPosNumericString", "abcabc".lastIndexOf("a", "2" as unknown as number)],
    ["lastIndexOfPosNonNumericString", "abcabc".lastIndexOf("a", "nope" as unknown as number)],
    ["lastIndexOfPosBoolTrue", "abcabc".lastIndexOf("a", true as unknown as number)],
    ["lastIndexOfPosBoolFalse", "abcabc".lastIndexOf("a", false as unknown as number)],
    ["lastIndexOfEmptySearchOmitted", "abc".lastIndexOf("")],
    ["lastIndexOfEmptySearchPos2", "abc".lastIndexOf("", 2)],
    ["lastIndexOfEmptySearchNegative", "abc".lastIndexOf("", -1)],
    ["lastIndexOfMissing", "abcabc".lastIndexOf("z", 2)],
  ];
  for (const [fn, want] of expected) assert.equal(constNumber(fn), want, fn);
  assert.equal(constBool("lastIndexOfReproBool"), true, '"abcabc".lastIndexOf("a", 2) === 0');
});

test("verif #10128: concrete positions match real JS across the ToIntegerOrInfinity domain", () => {
  const samples = [Number.NaN, -Infinity, -5, -0.5, 0, 0.5, 1.9, 2, 2.9, 3, 3.5, 5, 6, 99, Infinity];
  for (const pos of samples) {
    assert.equal(
      constNumber("lastIndexOfParam", paramsFromNumbers({ pos })),
      "abcabc".lastIndexOf("a", pos),
      `lastIndexOf("a", ${String(pos)})`,
    );
    assert.equal(
      constNumber("lastIndexOfParamEmpty", paramsFromNumbers({ pos })),
      "abc".lastIndexOf("", pos),
      `lastIndexOf("", ${String(pos)})`,
    );
  }
});

test("verif #10128: symbolic receiver keeps the bounded symbolic result", () => {
  const { r, t } = symbolicNumber("lastIndexOfSymbolicReceiver", (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
    a: { kind: "str", t: ctx.String.const("a") },
  }));
  assert.ok(String(t).includes("__lastidx_"), "result is the symbolic lastIndexOf hole");
  const asums = r.assumptions.map((a) => String(a));
  assert.ok(asums.some((a) => a.includes("__lastidx_")), "bounds reference the hole");
  assert.ok(
    asums.some((a) => a.includes("__lastidx_") && a.includes("ite")),
    `upper bound clamps min(len(recv) - len(search), -1) (got: ${asums.join(" | ")})`,
  );

  const withPos = symbolicNumber("lastIndexOfSymbolicReceiverPos", (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
    a: { kind: "str", t: ctx.String.const("a") },
    pos: { kind: "num", t: ctx.Real.val(2) },
  }));
  assert.ok(String(withPos.t).includes("__lastidx_"), "symbolic receiver + constant position stays symbolic");
});

test("verif #10128: symbolic position degrades loudly, never folds the omitted-position result", () => {
  const cases: [string, ParamFactory][] = [
    ["lastIndexOfSymbolicPos", (ctx) => ({ pos: { kind: "num", t: ctx.Real.const("pos") } })],
    ["lastIndexOfParam", (ctx) => ({ pos: { kind: "num", t: ctx.Real.const("pos") } })],
    ["lastIndexOfSymbolicStringPos", (ctx) => ({ pos: { kind: "str", t: ctx.String.const("pos") } })],
  ];
  for (const [fn, makeParams] of cases) {
    const { r, degradations } = probeRaw(fn, makeParams);
    assert.equal(r.ret?.kind, "num", `${fn} returns a number term`);
    const t = (r.ret as { kind: "num"; t: Node }).t;
    assert.equal(typeof t.c, "undefined", `${fn} must not fold a symbolic position`);
    assert.ok(String(t).includes("__lastidx_"), `${fn} stays the symbolic hole`);
    assert.ok(
      degradations.some((d) => d.includes("lastIndexOf")),
      `expected explicit lastIndexOf degradation for ${fn} (got: ${degradations.join("; ") || "none"})`,
    );
  }
});
