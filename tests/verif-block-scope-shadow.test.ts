// #10190 — verif translator block scoping: block-local let/const shadowing
// must not overwrite an outer binding, while assignments to outer bindings
// (without a local declaration) must still update them.
//
// Solver-free: every case folds to a concrete return value, so the test runs
// everywhere and compares against the real JS runtime result of the fixture.
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import {
  blockShadowRestore,
  blockShadowSymbolic,
  blockShadowThenOuterMutation,
  assignmentToOuterUpdates,
  nestedBlockShadowRestore,
  nestedOuterAssignment,
  forHeadShadowRestore,
  forOfHeadShadowRestore,
} from "./fixtures/verif-block-scope-shadow.js";

const file = resolve(import.meta.dirname, "fixtures/verif-block-scope-shadow.ts");

type Ctx = import("../verif/terms.js").Context;
type SymVal = import("../verif/symbolic.js").SymVal;

function concreteReturn(fn: string, params: Record<string, SymVal> = {}): number {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params, ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `${fn}: no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn}: expected numeric return, got ${r.ret?.kind}`);
  const c = (r.ret.t as { c?: unknown }).c;
  assert.equal(typeof c, "number", `${fn}: expected a folded concrete number`);
  return c as number;
}

test("verif #10190 JS oracle: fixtures match real JS semantics", () => {
  assert.equal(blockShadowRestore(), 1);
  assert.equal(blockShadowSymbolic(true), 1);
  assert.equal(blockShadowSymbolic(false), 1);
  assert.equal(blockShadowThenOuterMutation(), 2);
  assert.equal(assignmentToOuterUpdates(), 5);
  assert.equal(nestedBlockShadowRestore(), 1);
  assert.equal(nestedOuterAssignment(), 3);
  assert.equal(forHeadShadowRestore(), 10);
  assert.equal(forOfHeadShadowRestore(), 1);
});

test("verif #10190: block-local let/const shadow restores outer binding (const-true if)", () => {
  assert.equal(concreteReturn("blockShadowRestore"), 1);
});

test("verif #10190: symbolic if branch does not leak block-local shadow", () => {
  const ctx = newCtx();
  const flag: SymVal = { kind: "bool", t: ctx.Bool.const("flag") };
  const r = translateFunction({ file, function: "blockShadowSymbolic", params: { flag }, ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num");
  assert.equal((r.ret.t as { c?: unknown }).c, 1);
});

test("verif #10190: outer binding survives a shadowing block and mutations continue", () => {
  assert.equal(concreteReturn("blockShadowThenOuterMutation"), 2);
});

test("verif #10190: assignment to an outer binding without a block declaration still updates it", () => {
  assert.equal(concreteReturn("assignmentToOuterUpdates"), 5);
});

test("verif #10190: nested blocks restore LIFO and outer assignments propagate", () => {
  assert.equal(concreteReturn("nestedBlockShadowRestore"), 1);
  assert.equal(concreteReturn("nestedOuterAssignment"), 3);
});

test("verif #10190: for-loop head let/const binding does not leak or clobber outer", () => {
  assert.equal(concreteReturn("forHeadShadowRestore"), 10);
});

test("verif #10190: for-of head const binding does not leak or clobber outer", () => {
  assert.equal(concreteReturn("forOfHeadShadowRestore"), 1);
});
