/**
 * #10242 — verif translator global `isNaN` constant folding and loud
 * degradation.
 *
 * `isNaN(x)` previously returned `{ kind: "any" }` with NO degradation for
 * every non-number argument (including constant strings) and folded a
 * symbolic number to a silent constant `false`; `NaN` itself was an unbound
 * identifier. Every constant now folds by JS ToNumber exactly, and any
 * non-constant/symbolic argument records a loud degradation instead of
 * silently producing `any` or a wrong constant.
 *
 * Solver-free: only translateFunction probes + term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-isnan.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { c?: number | string | boolean; toString(): string };
type ParamFactory = (ctx: Ctx) => Record<string, SymVal>;

function probe(fn: string, makeParams: ParamFactory = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, degradations };
}

function constBool(fn: string, expected: boolean): void {
  const { r, degradations } = probe(fn);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "bool", `${fn} returns a bool term`);
  const t = (r.ret as { kind: "bool"; t: Node }).t;
  assert.equal(t.c, expected, `${fn} = ${expected} (got ${String(t)})`);
}

test("verif #10242: constant arguments fold isNaN exactly by JS ToNumber", () => {
  const cases: [string, boolean][] = [
    ["isNanAbcString", true],
    ["isNanEmptyString", false],
    ["isNanNumericString", false],
    ["isNanWhitespaceString", false],
    ["isNanHexString", false],
    ["isNanInfinityString", false],
    ["isNanTrailingGarbageString", true],
    ["isNanUndefined", true],
    ["isNanNull", false],
    ["isNanTrue", false],
    ["isNanFalse", false],
    ["isNanNumber", false],
    ["isNanNaN", true],
  ];
  for (const [fn, expected] of cases) constBool(fn, expected);
});

test("verif #10242: symbolic arguments degrade loudly instead of folding", () => {
  const cases: [string, ParamFactory, string][] = [
    ["isNanSymbolicString", (ctx) => ({ s: { kind: "str", t: ctx.String.const("s") } }), "isNaN on symbolic string"],
    ["isNanSymbolicNumber", (ctx) => ({ x: { kind: "num", t: ctx.Real.const("x") } }), "isNaN on symbolic number"],
    ["isNanSymbolicBoolean", (ctx) => ({ b: { kind: "bool", t: ctx.Bool.const("b") } }), "isNaN on symbolic boolean"],
  ];
  for (const [fn, makeParams, needle] of cases) {
    const { r, degradations } = probe(fn, makeParams);
    assert.equal(
      degradations.filter((d) => d.includes(needle)).length,
      1,
      `${fn} records exactly one ${JSON.stringify(needle)} degradation (got: ${degradations.join("; ") || "none"})`,
    );
    assert.equal(r.ret?.kind, "any", `${fn} must not silently fold a symbolic value`);
  }
});

test("verif #10242: non-numeric objects/arrays degrade loudly", () => {
  for (const [fn, needle] of [
    ["isNanArray", "isNaN on arr"],
    ["isNanObject", "isNaN on obj"],
  ] as const) {
    const { r, degradations } = probe(fn);
    assert.ok(
      degradations.some((d) => d.includes(needle)),
      `${fn}: expected degradation containing ${JSON.stringify(needle)} (got: ${degradations.join("; ") || "none"})`,
    );
    assert.equal(r.ret?.kind, "any", `${fn} degrades to an opaque value`);
  }
});

test("verif #10242: conditionally nullish and degraded arguments degrade loudly", () => {
  const conditional = probe("isNanConditionalNullish", (ctx) => ({ cond: { kind: "bool", t: ctx.Bool.const("cond") } }));
  assert.ok(
    conditional.degradations.some((d) => d.includes("isNaN on conditionally nullish value")),
    `conditional nullish: expected degradation (got: ${conditional.degradations.join("; ") || "none"})`,
  );
  assert.equal(conditional.r.ret?.kind, "any", "conditional nullish does not fold a wrong constant");

  const degraded = probe("isNanDegradedArgument");
  assert.ok(
    degraded.degradations.some((d) => d.includes("isNaN on degraded value")),
    `degraded arg: expected degradation (got: ${degraded.degradations.join("; ") || "none"})`,
  );
  assert.equal(degraded.r.ret?.kind, "any", "degraded argument stays opaque");
});
