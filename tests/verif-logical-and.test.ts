/**
 * #10115 — verif translator logical `&&`/`||` value semantics.
 *
 * `a && b` in JS yields `a` when a is falsy, else `b`; the selected
 * operand's VALUE type is preserved (not coerced to boolean). A symbolic
 * left operand with a same-kind right operand merges via ite over
 * truthiness; incompatible operand kinds are unrepresentable and must
 * degrade loudly instead of folding to a boolean. Pure boolean operands
 * keep the exact boolean conjunction/disjunction.
 *
 * Solver-free: only translateFunction probes + term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-logical-and.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op?: string; c?: number | string | boolean; kids?: readonly Node[]; toString(): string };

function probe(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { ret: r.ret, degradations };
}

function termOf(ret: SymVal | null): Node {
  assert.ok(ret && (ret.kind === "str" || ret.kind === "num" || ret.kind === "bool"), "scalar term expected");
  return (ret as { t: Node }).t;
}

test("verif #10115: typeof(c && 'text') keeps the string type (no boolean fold)", () => {
  const sym = probe("andTypeofString", (ctx) => ({ c: { kind: "str", t: ctx.String.const("c") } }));
  assert.deepEqual(sym.degradations, [], `no degradations expected (got: ${sym.degradations.join("; ")})`);
  assert.equal(sym.ret?.kind, "str");
  assert.equal(termOf(sym.ret).c, "string", "typeof of a string-typed && result is 'string'");

  for (const [val, expected] of [["", "string"], ["hi", "string"]] as const) {
    const concrete = probe("andTypeofString", (ctx) => ({ c: { kind: "str", t: ctx.String.val(val) } }));
    assert.deepEqual(concrete.degradations, [], `no degradations for c=${JSON.stringify(val)}`);
    assert.equal(termOf(concrete.ret).c, expected);
  }
});

test("verif #10115: mixed bool/string && degrades loudly instead of folding to boolean", () => {
  const { ret, degradations } = probe("andTypeofBool", (ctx) => ({ c: { kind: "bool", t: ctx.Bool.const("c") } }));
  assert.ok(
    degradations.some((d) => d.includes("&& across incompatible operand kinds")),
    `expected a loud && degradation (got: ${degradations.join("; ") || "none"})`,
  );
  assert.notEqual(ret?.kind, "bool", "the mixed-kind result must not be folded to a boolean value");
  assert.equal(ret?.kind, "str", "typeof still produces a string-typed value");
  const t = termOf(ret);
  assert.notEqual(t.c, "boolean", "must not silently fold to 'boolean'");
  assert.notEqual(t.c, "string", "must not silently fold to 'string'");
});

test("verif #10115: value context returns the left operand when falsy and the right when truthy", () => {
  const falsy = probe("andValue", (ctx) => ({ c: { kind: "str", t: ctx.String.val("") } }));
  assert.deepEqual(falsy.degradations, [], "no degradations for falsy left");
  assert.equal(falsy.ret?.kind, "str");
  assert.equal(termOf(falsy.ret).c, "", "'' && 'text' is ''");

  const truthy = probe("andValue", (ctx) => ({ c: { kind: "str", t: ctx.String.val("x") } }));
  assert.deepEqual(truthy.degradations, [], "no degradations for truthy left");
  assert.equal(truthy.ret?.kind, "str");
  assert.equal(termOf(truthy.ret).c, "text", "'x' && 'text' is 'text'");

  const sym = probe("andValue", (ctx) => ({ c: { kind: "str", t: ctx.String.const("c") } }));
  assert.deepEqual(sym.degradations, [], "no degradations for symbolic string &&");
  assert.equal(sym.ret?.kind, "str", "string value type is preserved");
  const t = termOf(sym.ret);
  assert.equal(t.op, "ite", "symbolic left yields ite over truthiness");
  assert.equal(t.kids?.[1]?.c, "text", "truthy branch is the right operand");
  assert.equal(String(t.kids?.[2]), "c", "falsy branch is the left operand");
});

test("verif #10115: numeric && preserves number type and folds constants", () => {
  const zero = probe("andNumber", (ctx) => ({ n: { kind: "num", t: ctx.Real.val(0) } }));
  assert.deepEqual(zero.degradations, [], "no degradations for 0 && 5");
  assert.equal(zero.ret?.kind, "num");
  assert.equal(termOf(zero.ret).c, 0, "0 && 5 is 0");

  const nz = probe("andNumber", (ctx) => ({ n: { kind: "num", t: ctx.Real.val(3) } }));
  assert.deepEqual(nz.degradations, [], "no degradations for 3 && 5");
  assert.equal(nz.ret?.kind, "num");
  assert.equal(termOf(nz.ret).c, 5, "3 && 5 is 5");

  const sym = probe("andNumber", (ctx) => ({ n: { kind: "num", t: ctx.Real.const("n") } }));
  assert.deepEqual(sym.degradations, [], "no degradations for symbolic numeric &&");
  assert.equal(sym.ret?.kind, "num", "numeric value type is preserved");
  const t = termOf(sym.ret);
  assert.equal(t.op, "ite", "symbolic numeric left yields ite");
  assert.equal(t.kids?.[1]?.c, 5, "truthy branch is the right operand");
  assert.equal(String(t.kids?.[2]), "n", "falsy branch is the left operand");
});

test("verif #10115: boolean context if (a && b) stays a boolean conjunction", () => {
  const { ret, degradations } = probe("andCondition", (ctx) => ({
    a: { kind: "bool", t: ctx.Bool.const("a") },
    b: { kind: "bool", t: ctx.Bool.const("b") },
  }));
  assert.deepEqual(degradations, [], `no degradations expected (got: ${degradations.join("; ")})`);
  assert.equal(ret?.kind, "num", "branch merge returns a numeric term");
  const t = termOf(ret);
  assert.equal(t.op, "ite", "if branch stays symbolic");
  assert.equal(String(t.kids?.[0]), "(and a b)", "condition is the boolean conjunction");
  assert.equal(t.kids?.[1]?.c, 1);
  assert.equal(t.kids?.[2]?.c, 0);
});

test("verif #10115: boolean context if (c && 'text') folds truthiness without degradation", () => {
  const { ret, degradations } = probe("andConditionMixed", (ctx) => ({ c: { kind: "bool", t: ctx.Bool.const("c") } }));
  assert.deepEqual(degradations, [], `no degradations expected (got: ${degradations.join("; ")})`);
  assert.equal(ret?.kind, "num", "branch merge returns a numeric term");
  const t = termOf(ret);
  assert.equal(t.op, "ite", "if branch stays symbolic");
  assert.equal(String(t.kids?.[0]), "c", "condition reduces to the boolean left operand's truthiness");
  assert.equal(t.kids?.[1]?.c, 1);
  assert.equal(t.kids?.[2]?.c, 0);
});

test("verif #10115: pure boolean && is unchanged (exact boolean conjunction)", () => {
  const { ret, degradations } = probe("andBool", (ctx) => ({
    a: { kind: "bool", t: ctx.Bool.const("a") },
    b: { kind: "bool", t: ctx.Bool.const("b") },
  }));
  assert.deepEqual(degradations, [], `no degradations expected (got: ${degradations.join("; ")})`);
  assert.equal(ret?.kind, "bool", "pure boolean && returns a boolean");
  assert.equal(String(termOf(ret)), "(and a b)");
});

test("verif #10115: || keeps value semantics consistent", () => {
  const falsy = probe("orValue", (ctx) => ({ c: { kind: "str", t: ctx.String.val("") } }));
  assert.deepEqual(falsy.degradations, [], "no degradations for falsy || left");
  assert.equal(falsy.ret?.kind, "str");
  assert.equal(termOf(falsy.ret).c, "fallback", "'' || 'fallback' is 'fallback'");

  const truthy = probe("orValue", (ctx) => ({ c: { kind: "str", t: ctx.String.val("x") } }));
  assert.deepEqual(truthy.degradations, [], "no degradations for truthy || left");
  assert.equal(truthy.ret?.kind, "str");
  assert.equal(termOf(truthy.ret).c, "x", "'x' || 'fallback' is 'x'");

  const sym = probe("orValue", (ctx) => ({ c: { kind: "str", t: ctx.String.const("c") } }));
  assert.deepEqual(sym.degradations, [], "no degradations for symbolic ||");
  assert.equal(sym.ret?.kind, "str", "string value type is preserved");
  const t = termOf(sym.ret);
  assert.equal(t.op, "ite", "symbolic || yields ite");
  assert.equal(String(t.kids?.[1]), "c", "truthy branch is the left operand");
  assert.equal(t.kids?.[2]?.c, "fallback", "falsy branch is the right operand");
});
