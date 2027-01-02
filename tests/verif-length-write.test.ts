/**
 * #10232 — unsupported lvalue writes must degrade loudly instead of being
 * silently dropped. Constant array length writes are modeled exactly
 * (truncate/extend); writes on string/number/bool/nullish/degraded bases and
 * non-constant array length writes record a degradation. Supported element
 * and object-field writes stay exact and degradation-free.
 *
 * Solver-free: translateFunction probes only.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx, type Context } from "../verif/terms.js";
import * as fixture from "./fixtures/verif-length-write.js";

const file = resolve(import.meta.dirname, "fixtures/verif-length-write.ts");

type Params = (ctx: Context) => Record<string, SymVal>;
const noParams: Params = () => ({});

function probe(fn: string, params: Params = noParams) {
  const ctx = newCtx();
  return translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
}

function constNum(fn: string): number {
  const r = probe(fn);
  assert.deepEqual(r.degradations, [], `no degradations expected for ${fn} (got: ${r.degradations.join("; ")})`);
  assert.equal(r.ret?.kind, "num", `${fn} returns a numeric term`);
  const c = (r.ret as { kind: "num"; t: { c?: number } }).t.c;
  assert.equal(typeof c, "number", `${fn} folds to a numeric constant`);
  return c as number;
}

test("verif #10232: constant array length writes truncate/extend exactly (no stale fold)", () => {
  assert.equal(fixture.truncateArrayLength(), 1);
  assert.equal(constNum("truncateArrayLength"), fixture.truncateArrayLength());
  assert.equal(constNum("truncateArrayLength"), 1, "a=[10,20,30]; a.length=1 must fold 1, not the stale 3");

  assert.equal(fixture.truncateDropsTail(), 1);
  assert.equal(constNum("truncateDropsTail"), fixture.truncateDropsTail());
  assert.equal(constNum("truncateDropsTail"), 1, "truncated tail slot reads as undefined");

  assert.equal(fixture.extendArrayLength(), 4);
  assert.equal(constNum("extendArrayLength"), fixture.extendArrayLength());
  assert.equal(constNum("extendArrayLength"), 4, "a=[1,2]; a.length=4 must fold 4");

  assert.equal(fixture.extendCreatesHoles(), 1);
  assert.equal(constNum("extendCreatesHoles"), fixture.extendCreatesHoles());
  assert.equal(constNum("extendCreatesHoles"), 1, "extended slots are undefined holes");
});

test("verif #10232: symbolic array length write degrades loudly", () => {
  const ctx = newCtx();
  const elems: SymVal[] = [10, 20, 30].map((v): SymVal => ({ kind: "num", t: ctx.Real.val(v) }));
  const r = translateFunction({
    file,
    function: "writeSymbolicLength",
    params: {
      a: { kind: "arr", elems, len: ctx.Real.val(3) },
      n: { kind: "num", t: ctx.Real.const("n") },
    },
    ctx,
  }).exec();
  assert.ok(
    r.degradations.some((d) => d.includes("unsupported lvalue write") && d.includes("array length")),
    `expected loud unsupported array-length degradation, got: ${r.degradations.join("; ") || "none"}`,
  );
  assert.equal(fixture.writeSymbolicLength([10, 20, 30], 1), 1, "JS oracle: a.length=n truncates");
  assert.equal(fixture.writeSymbolicLength([10, 20, 30], 4), 4, "JS oracle: a.length=n extends");
});

test("verif #10232: writes on string/number/bool/nullish/opaque bases degrade loudly", () => {
  const cases: [string, string, () => void][] = [
    ["writeStringLength", "str base", () => { assert.throws(() => fixture.writeStringLength(), TypeError); }],
    ["writeNumberProperty", "num base", () => { assert.throws(() => fixture.writeNumberProperty(), TypeError); }],
    ["writeBooleanProperty", "bool base", () => { assert.throws(() => fixture.writeBooleanProperty(), TypeError); }],
    ["writeNullishProperty", "null base", () => { assert.throws(() => fixture.writeNullishProperty(), TypeError); }],
  ];
  for (const [fn, marker, checkOracle] of cases) {
    checkOracle();
    const r = probe(fn);
    assert.ok(
      r.degradations.some((d) => d.includes("unsupported lvalue write") && d.includes(marker)),
      `${fn} must record a loud degradation (got: ${r.degradations.join("; ") || "none"})`,
    );
  }
  const opaque = probe("writeOpaqueProperty", () => ({ u: { kind: "any" } }));
  assert.ok(
    opaque.degradations.some((d) => d.includes("unsupported lvalue write") && d.includes("any base")),
    `writeOpaqueProperty must record a loud degradation (got: ${opaque.degradations.join("; ") || "none"})`,
  );
  assert.equal(fixture.writeOpaqueProperty({}), 1, "JS oracle: property write on opaque object succeeds");
});

test("verif #10232: supported element/object writes stay exact and degradation-free", () => {
  assert.equal(fixture.writeArrayElement(), 5);
  assert.equal(constNum("writeArrayElement"), fixture.writeArrayElement());
  assert.equal(constNum("writeArrayElement"), 5);

  assert.equal(fixture.writeArrayElementLength(), 3);
  assert.equal(constNum("writeArrayElementLength"), fixture.writeArrayElementLength());
  assert.equal(constNum("writeArrayElementLength"), 3);

  assert.equal(fixture.writeObjectField(), 9);
  assert.equal(constNum("writeObjectField"), fixture.writeObjectField());
  assert.equal(constNum("writeObjectField"), 9);
});
