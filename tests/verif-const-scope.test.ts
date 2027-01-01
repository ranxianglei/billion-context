/**
 * #10084 — loadModule's walker registered nested (function-body) const
 * number/string/expression bindings as module-level constants, overwriting
 * same-name module consts (callModuleValue folded 2 instead of 1, etc.).
 * Only SourceFile-top-level const declarations may be registered.
 *
 * Solver-free: only translateFunction probes + constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-const-scope.ts");

type ConstTerm = { c?: number | string | boolean };

function probe(fn: string) {
  const ctx = newCtx();
  const { exec } = translateFunction({ file, function: fn, params: {}, ctx });
  const r = exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  return r;
}

function numConst(fn: string): number {
  const r = probe(fn);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a numeric term`);
  const c = (r.ret as { kind: "num"; t: ConstTerm }).t.c;
  assert.equal(typeof c, "number", `${fn} folds to a numeric constant`);
  return c as number;
}

function strConst(fn: string): string {
  const r = probe(fn);
  assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
  const c = (r.ret as { kind: "str"; t: ConstTerm }).t.c;
  assert.equal(typeof c, "string", `${fn} folds to a string constant`);
  return c as string;
}

test("verif #10084: nested const number/string/expression bindings do not overwrite module-level consts", () => {
  assert.equal(numConst("callModuleValue"), 1, "module value resolves to 1, not the nested 2");
  assert.equal(strConst("callModuleLabel"), "module", 'module label resolves to "module", not the nested "nested"');
  assert.equal(numConst("callModuleComputed"), 15, "module computed resolves to 15, not the nested 7");
});

test("verif #10084: nested functions still read their own local const values", () => {
  assert.equal(numConst("nestedSameName"), 2);
  assert.equal(strConst("nestedOwnLabel"), "nested");
  assert.equal(numConst("nestedOwnComputed"), 7);
});

test("verif #10084: module-level arrow const still resolves", () => {
  assert.equal(numConst("callModuleArrow"), 7);
});
