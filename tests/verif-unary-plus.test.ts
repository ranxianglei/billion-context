/**
 * #10116 — verif translator unary plus identity.
 *
 * `+x` was translated as identity, so `+s` on a symbolic string stayed a
 * string and `typeof +s` silently folded "string" (real "number"). Unary
 * plus must apply JS ToNumber: numeric-string constants fold exactly, null →
 * 0, boolean → 0/1, number identity; NaN/Infinity results (non-numeric or
 * symbolic strings, undefined, objects/arrays) are unrepresentable in SMT
 * Real and must degrade loudly — never a silent wrong constant — while the
 * result is always number-typed so `typeof +x` folds "number".
 *
 * Solver-free: only translateFunction probes + term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-unary-plus.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { c?: number | string | boolean; toString(): string };

function probe(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  return { ret: r.ret, degradations: r.degradations.filter((d) => !d.startsWith("template")) };
}

function constNum(fn: string): number {
  const { ret, degradations } = probe(fn);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(ret && ret.kind === "num", `${fn} returns a numeric term`);
  const t = (ret as { kind: "num"; t: Node }).t;
  assert.equal(typeof t.c, "number", `${fn} folds to a constant number (got ${String(t)})`);
  return t.c as number;
}

test("verif #10116: numeric-string constants fold with JS ToNumber", () => {
  assert.equal(constNum("plusNumericString"), 42, '+"42" = 42');
  assert.equal(constNum("plusEmptyString"), 0, '+"" = 0');
});

test("verif #10116: null, boolean and number operands fold exactly", () => {
  assert.equal(constNum("plusNull"), 0, "+null = 0");
  assert.equal(constNum("plusTrue"), 1, "+true = 1");
  assert.equal(constNum("plusFalse"), 0, "+false = 0");
  assert.equal(constNum("plusNumber"), 42, "+42 = 42");
});

test("verif #10116: non-numeric string degrades loudly and yields no wrong constant", () => {
  const { ret, degradations } = probe("plusNonNumericString");
  assert.ok(
    degradations.some((d) => d.includes("unary + on non-numeric string")),
    `expected a unary + non-numeric degradation (got: ${degradations.join("; ") || "none"})`,
  );
  assert.ok(ret && ret.kind === "num", "+abc is still a number-typed value");
  const t = (ret as { kind: "num"; t: Node }).t;
  assert.equal(t.c, undefined, `degraded unary + must not fold to a constant (got ${String(t)})`);
});

test("verif #10116: typeof +s on a symbolic string folds to number with degradation", () => {
  const { ret, degradations } = probe("typeofPlusString", (ctx) => ({ s: { kind: "str", t: ctx.String.const("s") } }));
  assert.ok(
    degradations.some((d) => d.includes("unary + on symbolic string")),
    `expected a symbolic-string degradation (got: ${degradations.join("; ") || "none"})`,
  );
  assert.ok(ret && ret.kind === "str", "typeof always produces a string-typed value");
  const t = (ret as { kind: "str"; t: Node }).t;
  assert.equal(t.c, "number", `typeof +s must fold "number" (got ${String(t)})`);
});

test("verif #10116: unary plus of a symbolic string yields an unknown numeric value", () => {
  const { ret, degradations } = probe("plusSymbolicString", (ctx) => ({ s: { kind: "str", t: ctx.String.const("s") } }));
  assert.ok(
    degradations.some((d) => d.includes("unary + on symbolic string")),
    `expected a symbolic-string degradation (got: ${degradations.join("; ") || "none"})`,
  );
  assert.ok(ret && ret.kind === "num", "unary plus produces a numeric value");
  const t = (ret as { kind: "num"; t: Node }).t;
  assert.equal(t.c, undefined, `symbolic-string ToNumber must stay unknown (got ${String(t)})`);
});

test("verif #10116: unary plus of a number is identity", () => {
  const { ret, degradations } = probe("plusNumberParam", (ctx) => {
    const x = ctx.Real.const("x");
    return { x: { kind: "num", t: x } };
  });
  assert.deepEqual(degradations, [], "no degradations expected for +number");
  assert.ok(ret && ret.kind === "num", "+x returns a numeric term");
  assert.equal(String((ret as { kind: "num"; t: Node }).t), "x", "+x keeps the operand term");
});

test("verif #10116: typeof +num folds number without degradation", () => {
  const { ret, degradations } = probe("typeofPlusNumberParam", (ctx) => ({ x: { kind: "num", t: ctx.Real.const("x") } }));
  assert.deepEqual(degradations, [], "no degradations expected for typeof +number");
  assert.ok(ret && ret.kind === "str", "typeof produces a string");
  assert.equal((ret as { kind: "str"; t: Node }).t.c, "number", 'typeof +num = "number"');
});

test("verif #10116: undefined, array and object operands degrade loudly", () => {
  for (const [fn, needle] of [
    ["plusUndefined", "unary + on undefined"],
    ["plusArray", "unary + on arr"],
    ["plusObject", "unary + on obj"],
  ] as const) {
    const { ret, degradations } = probe(fn);
    assert.ok(
      degradations.some((d) => d.includes(needle)),
      `${fn}: expected degradation containing ${JSON.stringify(needle)} (got: ${degradations.join("; ") || "none"})`,
    );
    assert.ok(ret && ret.kind === "num", `${fn}: result stays number-typed`);
    assert.equal((ret as { kind: "num"; t: Node }).t.c, undefined, `${fn}: no silent constant`);
  }
});

test("verif #10116: symbolic boolean becomes ite(cond, 1, 0)", () => {
  const { ret, degradations } = probe("plusBooleanParam", (ctx) => ({ b: { kind: "bool", t: ctx.Bool.const("b") } }));
  assert.deepEqual(degradations, [], "no degradations expected for +boolean");
  assert.ok(ret && ret.kind === "num", "+b returns a numeric term");
  const t = (ret as { kind: "num"; t: Node }).t;
  assert.equal(t.c, undefined, "+b is symbolic");
  assert.ok(String(t).includes("ite"), `+b merges via ite (got ${String(t)})`);
});
