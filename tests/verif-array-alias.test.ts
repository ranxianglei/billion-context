/**
 * #10118 — verif translator array alias writes.
 *
 * `const b = a` shares the array value, but array element writes and
 * mutator calls (push/splice) rebuilt the array and rebound only the
 * receiver NAME, leaving every alias (and the original binding when the
 * write went through the alias) with the stale contents/length. JS reference
 * semantics: the mutation must be visible through every binding holding the
 * same array value; an independent copy (spread) must stay isolated.
 *
 * Solver-free: direct translateFunction probes + constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import {
  aliasElementWriteReadStr,
  aliasElementWriteReadNum,
  aliasPushLength,
  aliasPushElement,
  aliasSpliceLength,
  spreadCopyElementNotShared,
  spreadCopyPushLengthNotShared,
  nonAliasedElementWrite,
  nonAliasedPush,
} from "./fixtures/verif-array-alias.js";

const file = resolve(import.meta.dirname, "fixtures/verif-array-alias.ts");

type ConstTerm = { c?: number | string };

function probe(fn: string): SymVal {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: {}, ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret, `${fn} returns a value`);
  return r.ret;
}

function constNum(fn: string): number {
  const v = probe(fn);
  assert.equal(v.kind, "num", `${fn} returns a number term`);
  const c = (v as { kind: "num"; t: ConstTerm }).t.c;
  assert.equal(typeof c, "number", `${fn} folds to a numeric constant`);
  return c as number;
}

function constStr(fn: string): string {
  const v = probe(fn);
  assert.equal(v.kind, "str", `${fn} returns a string term`);
  const c = (v as { kind: "str"; t: ConstTerm }).t.c;
  assert.equal(typeof c, "string", `${fn} folds to a string constant`);
  return c as string;
}

test("verif #10118: element write through an alias is visible on the original", () => {
  assert.equal(constStr("aliasElementWriteReadStr"), aliasElementWriteReadStr());
  assert.equal(constStr("aliasElementWriteReadStr"), "z");
  assert.equal(constNum("aliasElementWriteReadNum"), aliasElementWriteReadNum());
  assert.equal(constNum("aliasElementWriteReadNum"), 17);
});

test("verif #10118: push through an alias updates the original length and contents", () => {
  assert.equal(constNum("aliasPushLength"), aliasPushLength());
  assert.equal(constNum("aliasPushLength"), 2);
  assert.equal(constNum("aliasPushElement"), aliasPushElement());
  assert.equal(constNum("aliasPushElement"), 5);
});

test("verif #10118: splice through an alias is visible on the original", () => {
  assert.equal(constNum("aliasSpliceLength"), aliasSpliceLength());
  assert.equal(constNum("aliasSpliceLength"), 23);
});

test("verif #10118: an independent copy (spread) is not shared with the original", () => {
  assert.equal(constNum("spreadCopyElementNotShared"), spreadCopyElementNotShared());
  assert.equal(constNum("spreadCopyElementNotShared"), 1);
  assert.equal(constNum("spreadCopyPushLengthNotShared"), spreadCopyPushLengthNotShared());
  assert.equal(constNum("spreadCopyPushLengthNotShared"), 23);
});

test("verif #10118: non-aliased array writes unchanged", () => {
  assert.equal(constNum("nonAliasedElementWrite"), nonAliasedElementWrite());
  assert.equal(constNum("nonAliasedElementWrite"), 42);
  assert.equal(constNum("nonAliasedPush"), nonAliasedPush());
  assert.equal(constNum("nonAliasedPush"), 23);
});
