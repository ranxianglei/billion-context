/**
 * #10187 — verif translator delete propagation to alias bindings.
 *
 * `delete obj.k` / `delete obj[k]` rebuild the object and rebind only the
 * written name, so every alias binding still holding the old object
 * (`const c = o`, a container field/slot `{ byRef }`) kept the stale
 * contents: `const o = { a: 1 }; const c = o; delete c.a; o.a` still folded
 * to 1 (JS: undefined). JS reference semantics: a delete mutates the object
 * in place and must be visible through every binding and container holding
 * the same value; an independent copy (spread) stays isolated.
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
  deleteMemberThroughAlias,
  deleteMemberOnOriginalThroughAlias,
  deleteElementThroughAlias,
  deleteChainedAlias,
  deleteMemberInContainer,
  deleteMemberInArraySlot,
  deleteMemberIndependentCopy,
  conditionalDeleteAlias,
  deleteSymbolicKeyAlias,
  deleteScratchAliasShape,
  deleteMapFieldAliasShape,
} from "./fixtures/verif-delete-alias.js";

const file = resolve(import.meta.dirname, "fixtures/verif-delete-alias.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op?: string; c?: number | string | boolean; kids?: readonly Node[] };
type ParamFactory = (ctx: Ctx) => Record<string, SymVal>;

function probe(fn: string, makeParams: ParamFactory = () => ({})): SymVal & { t?: Node } {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret, `${fn} returns a value`);
  return r.ret as SymVal & { t?: Node };
}

function constNum(fn: string, makeParams?: ParamFactory): number {
  const v = probe(fn, makeParams);
  assert.equal(v.kind, "num", `${fn} returns a number term`);
  const c = (v as { kind: "num"; t: Node }).t.c;
  assert.equal(typeof c, "number", `${fn} folds to a numeric constant`);
  return c as number;
}

const boolFlag = (ctx: Ctx, v: boolean): Record<string, SymVal> => ({ c: { kind: "bool", t: ctx.Bool.val(v) } });
const symStr = (ctx: Ctx, v: string): Record<string, SymVal> => ({ k: { kind: "str", t: ctx.String.val(v) } });

test("verif #10187: member delete through an alias is visible on the original", () => {
  assert.equal(constNum("deleteMemberThroughAlias"), deleteMemberThroughAlias());
  assert.equal(constNum("deleteMemberThroughAlias"), 1);
  assert.equal(constNum("deleteMemberOnOriginalThroughAlias"), deleteMemberOnOriginalThroughAlias());
  assert.equal(constNum("deleteMemberOnOriginalThroughAlias"), 1);
  assert.equal(constNum("deleteChainedAlias"), deleteChainedAlias());
  assert.equal(constNum("deleteChainedAlias"), 1);
});

test("verif #10187: element delete through an alias is visible on the original", () => {
  assert.equal(constNum("deleteElementThroughAlias"), deleteElementThroughAlias());
  assert.equal(constNum("deleteElementThroughAlias"), 1);
});

test("verif #10187: delete is visible through containers holding the object", () => {
  assert.equal(constNum("deleteMemberInContainer"), deleteMemberInContainer());
  assert.equal(constNum("deleteMemberInContainer"), 1);
  assert.equal(constNum("deleteMemberInArraySlot"), deleteMemberInArraySlot());
  assert.equal(constNum("deleteMemberInArraySlot"), 1);
});

test("verif #10187: an independent spread copy is not affected by delete", () => {
  assert.equal(constNum("deleteMemberIndependentCopy"), deleteMemberIndependentCopy());
  assert.equal(constNum("deleteMemberIndependentCopy"), 1);
});

test("verif #10187: conditional delete propagates through the alias guard", () => {
  const sym = probe("conditionalDeleteAlias", (ctx) => ({ c: { kind: "bool", t: ctx.Bool.const("c") } }));
  assert.equal(sym.kind, "num");
  assert.equal(sym.t?.c, undefined, "conditional delete must not fold to a constant");
  assert.equal(sym.t?.op, "ite");
  assert.equal(sym.t?.kids?.[1]?.c, 1, "c = true: alias sees the deletion");
  assert.equal(sym.t?.kids?.[2]?.c, 2, "c = false: alias keeps the value");

  const on = probe("conditionalDeleteAlias", (ctx) => boolFlag(ctx, true));
  assert.equal((on as { t: Node }).t.c, conditionalDeleteAlias(true));
  assert.equal((on as { t: Node }).t.c, 1);
  const off = probe("conditionalDeleteAlias", (ctx) => boolFlag(ctx, false));
  assert.equal((off as { t: Node }).t.c, conditionalDeleteAlias(false));
  assert.equal((off as { t: Node }).t.c, 2);
});

test("verif #10187: symbolic-key delete propagates to the alias", () => {
  assert.equal(constNum("deleteSymbolicKeyAlias", (ctx) => symStr(ctx, "a")), deleteSymbolicKeyAlias("a"));
  assert.equal(constNum("deleteSymbolicKeyAlias", (ctx) => symStr(ctx, "a")), 11);
  assert.equal(constNum("deleteSymbolicKeyAlias", (ctx) => symStr(ctx, "b")), deleteSymbolicKeyAlias("b"));
  assert.equal(constNum("deleteSymbolicKeyAlias", (ctx) => symStr(ctx, "b")), 0);

  const sym = probe("deleteSymbolicKeyAlias", (ctx) => ({ k: { kind: "str", t: ctx.String.const("k") } }));
  assert.equal(sym.kind, "num");
  assert.equal(sym.t?.c, undefined, "symbolic key delete must not fold to a constant");
});

test("verif #10187: guarded reachability — kernel/src/refs.ts scratch alias delete shape", () => {
  assert.equal(constNum("deleteScratchAliasShape"), deleteScratchAliasShape());
  assert.equal(constNum("deleteScratchAliasShape"), 1);
  assert.equal(constNum("deleteMapFieldAliasShape"), deleteMapFieldAliasShape());
  assert.equal(constNum("deleteMapFieldAliasShape"), 1);
});
