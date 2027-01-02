/**
 * #10255 — optional calls on Map/Set receivers folded as missing methods.
 *
 * The optional-chain guard required an object FIELD named like the method,
 * but Map/Set receivers model their entries in `__map_entries`/`__set_values`
 * and dispatch methods through mapSetOp. As a result `m?.get("a") ?? -1`
 * folded -1 and `s?.has("a") ?? false` folded false on a definitely present
 * receiver. Optional calls on Map/Set must dispatch to the real Map/Set
 * method when the receiver is present and return undefined on the receiver's
 * absence arm: a maybe-nullish receiver folds to ite(absence, undefined,
 * result), not a bare success or a bare undefined.
 *
 * Solver-free: translateFunction probes over emitted terms + real JS oracle
 * from the fixture.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import {
  mapGetConst,
  mapHasPresentConst,
  mapHasMissingConst,
  setHasPresentConst,
  setHasMissingConst,
  mapGetLiteralReceiver,
  mapGetNullable,
  mapGetNullableNoFallback,
  mapGetNullableGuard,
  setHasNullable,
  setHasNullableMissFallback,
  setHasNullableMissGuard,
  mapSetOptionalPresent,
  mapSetOptionalNullable,
  mapSetOptionalNullableGuard,
  setAddOptionalPresent,
  mapSetOptionalMemberFieldRead,
  mapSetOptionalMemberReadBack,
  mapSetOptionalMemberReadBackGuard,
  mapSetMemberPresentFieldRead,
} from "./fixtures/verif-mapset-optional.js";

const file = resolve(import.meta.dirname, "fixtures/verif-mapset-optional.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op?: string; c?: number | string | boolean; kids?: readonly Node[] };
type TaggedVal = SymVal & { t?: Node; nullUnder?: Node; undefUnder?: Node };
type Fixture = (...args: boolean[]) => unknown;

function probe(fn: Fixture, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn.name, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, ret: r.ret as TaggedVal | null, degradations };
}

function noDegradations(degradations: string[], label: string): void {
  assert.deepEqual(degradations, [], `${label}: no degradations expected (got: ${degradations.join("; ")})`);
}

function expectNum(fn: Fixture, expected: number): void {
  const { ret, degradations } = probe(fn);
  noDegradations(degradations, fn.name);
  assert.equal(ret?.kind, "num", `${fn.name} returns a numeric value`);
  assert.equal(ret?.t?.c, expected, `${fn.name} = ${expected} (got ${String(ret?.t)})`);
}

function expectBool(fn: Fixture, expected: boolean): void {
  const { ret, degradations } = probe(fn);
  noDegradations(degradations, fn.name);
  assert.equal(ret?.kind, "bool", `${fn.name} returns a boolean value`);
  assert.equal(ret?.t?.c, expected, `${fn.name} = ${expected} (got ${String(ret?.t)})`);
}

function condProbe(fn: Fixture, value: boolean) {
  return probe(fn, (ctx) => ({ cond: { kind: "bool", t: ctx.Bool.val(value) } }));
}

function symbolicProbe(fn: Fixture) {
  return probe(fn, (ctx) => ({ cond: { kind: "bool", t: ctx.Bool.const("cond") } }));
}

function evalBool(t: Node | undefined, env: Record<string, boolean>): boolean {
  assert.ok(t, "expected a boolean term");
  const node = t;
  const kids = node.kids ?? [];
  if (kids.length === 0 && typeof node.c === "boolean") return node.c;
  if (kids.length === 0 && node.op !== undefined && node.op in env) return env[node.op]!;
  const fn = kids.length > 0 ? kids[0]?.op : node.op;
  const arg = (i: number) => evalBool(kids[i], env);
  if (fn === "not") return !arg(1);
  if (fn === "and") return arg(1) && arg(2);
  if (fn === "or") return arg(1) || arg(2);
  throw new Error(`unexpected boolean term: ${JSON.stringify(node).slice(0, 200)}`);
}

/** The condition holds exactly on the absent arm (cond = false). */
function isAbsenceCond(t: Node | undefined): boolean {
  if (!t) return false;
  return evalBool(t, { cond: false }) === true && evalBool(t, { cond: true }) === false;
}

test("verif #10255: JS oracle — optional Map/Set calls match the folded values", () => {
  assert.equal(mapGetConst(), 5);
  assert.equal(mapHasPresentConst(), true);
  assert.equal(mapHasMissingConst(), false);
  assert.equal(setHasPresentConst(), true);
  assert.equal(setHasMissingConst(), false);
  assert.equal(mapGetLiteralReceiver(), 5);
  assert.equal(mapGetNullable(true), 5);
  assert.equal(mapGetNullable(false), -1);
  assert.equal(mapGetNullableNoFallback(true), 5);
  assert.equal(mapGetNullableNoFallback(false), undefined);
  assert.equal(mapGetNullableGuard(true), 5);
  assert.equal(mapGetNullableGuard(false), -1);
  assert.equal(setHasNullable(true), true);
  assert.equal(setHasNullable(false), false);
  assert.equal(setHasNullableMissFallback(true), false);
  assert.equal(setHasNullableMissFallback(false), true);
  assert.equal(setHasNullableMissGuard(true), false);
  assert.equal(setHasNullableMissGuard(false), true);
  assert.equal(mapSetOptionalPresent(), 7);
  assert.equal(mapSetOptionalNullable(true), 7);
  assert.equal(mapSetOptionalNullable(false), -1);
  assert.equal(mapSetOptionalNullableGuard(true), 7);
  assert.equal(mapSetOptionalNullableGuard(false), -1);
  assert.equal(setAddOptionalPresent(), true);
  assert.equal(mapSetOptionalMemberFieldRead(true), 1);
  assert.equal(mapSetOptionalMemberFieldRead(false), 1);
  assert.equal(mapSetOptionalMemberReadBack(true), 7);
  assert.equal(mapSetOptionalMemberReadBack(false), -1);
  assert.equal(mapSetOptionalMemberReadBackGuard(true), 7);
  assert.equal(mapSetOptionalMemberReadBackGuard(false), -1);
  assert.equal(mapSetMemberPresentFieldRead(), 1);
});

test("verif #10255: optional get/has on definitely present Map/Set dispatch to the method", () => {
  expectNum(mapGetConst, 5);
  expectNum(mapGetLiteralReceiver, 5);
  expectBool(mapHasPresentConst, true);
  expectBool(mapHasMissingConst, false);
  expectBool(setHasPresentConst, true);
  expectBool(setHasMissingConst, false);
});

test("verif #10255: optional set/add on a present Map/Set dispatch and mutate", () => {
  expectNum(mapSetOptionalPresent, 7);
  expectBool(setAddOptionalPresent, true);
  expectNum(mapSetMemberPresentFieldRead, 1);
});

test("verif #10255: nullable Map/Set receiver folds the absence arm to undefined (constant cond)", () => {
  const cases: [Fixture, boolean, { kind: "num" | "bool" | "undef"; c?: number | boolean }][] = [
    [mapGetNullable, true, { kind: "num", c: 5 }],
    [mapGetNullable, false, { kind: "num", c: -1 }],
    [mapGetNullableNoFallback, true, { kind: "num", c: 5 }],
    [mapGetNullableNoFallback, false, { kind: "undef" }],
    [mapGetNullableGuard, true, { kind: "num", c: 5 }],
    [mapGetNullableGuard, false, { kind: "num", c: -1 }],
    [setHasNullable, true, { kind: "bool", c: true }],
    [setHasNullable, false, { kind: "bool", c: false }],
    [setHasNullableMissFallback, true, { kind: "bool", c: false }],
    [setHasNullableMissFallback, false, { kind: "bool", c: true }],
    [setHasNullableMissGuard, true, { kind: "bool", c: false }],
    [setHasNullableMissGuard, false, { kind: "bool", c: true }],
    [mapSetOptionalNullable, true, { kind: "num", c: 7 }],
    [mapSetOptionalNullable, false, { kind: "num", c: -1 }],
    [mapSetOptionalNullableGuard, true, { kind: "num", c: 7 }],
    [mapSetOptionalNullableGuard, false, { kind: "num", c: -1 }],
    [mapSetOptionalMemberFieldRead, true, { kind: "num", c: 1 }],
    [mapSetOptionalMemberFieldRead, false, { kind: "num", c: 1 }],
    [mapSetOptionalMemberReadBack, true, { kind: "num", c: 7 }],
    [mapSetOptionalMemberReadBack, false, { kind: "num", c: -1 }],
    [mapSetOptionalMemberReadBackGuard, true, { kind: "num", c: 7 }],
    [mapSetOptionalMemberReadBackGuard, false, { kind: "num", c: -1 }],
  ];
  for (const [fn, cond, want] of cases) {
    const { ret, degradations } = condProbe(fn, cond);
    noDegradations(degradations, `${fn.name} (cond=${cond})`);
    assert.equal(ret?.kind, want.kind, `${fn.name} cond=${cond} kind`);
    if (want.kind !== "undef") assert.equal(ret?.t?.c, want.c, `${fn.name} cond=${cond} value`);
  }
});

test("verif #10255: symbolically nullable receiver produces ite on the absence condition", () => {
  const get = symbolicProbe(mapGetNullableGuard);
  noDegradations(get.degradations, `${mapGetNullableGuard.name} symbolic`);
  assert.equal(get.ret?.kind, "num");
  assert.equal(get.ret?.t?.op, "ite", "guard selects between the absent and present arms");
  assert.equal(get.ret?.t?.kids?.[1]?.c, -1, "absent arm takes the fallback");
  assert.equal(get.ret?.t?.kids?.[2]?.c, 5, "present arm takes the Map value");
  assert.ok(isAbsenceCond(get.ret?.t?.kids?.[0]), "ite condition is the receiver absence (¬cond)");

  const has = symbolicProbe(setHasNullableMissGuard);
  noDegradations(has.degradations, `${setHasNullableMissGuard.name} symbolic`);
  assert.equal(has.ret?.kind, "bool");
  assert.equal(has.ret?.t?.op, "ite");
  assert.equal(has.ret?.t?.kids?.[1]?.c, true, "absent arm takes the fallback");
  assert.equal(has.ret?.t?.kids?.[2]?.c, false, "present arm returns Set.has miss");
  assert.ok(isAbsenceCond(has.ret?.t?.kids?.[0]), "ite condition is the receiver absence (¬cond)");

  const noFallback = symbolicProbe(mapGetNullableNoFallback);
  noDegradations(noFallback.degradations, `${mapGetNullableNoFallback.name} symbolic`);
  assert.equal(noFallback.ret?.kind, "num");
  assert.equal(noFallback.ret?.t?.c, 5, "present arm keeps the Map value");
  assert.ok(isAbsenceCond(noFallback.ret?.undefUnder), "undefined exactly on the receiver absence (¬cond)");

  const nullableSet = symbolicProbe(mapSetOptionalNullableGuard);
  noDegradations(nullableSet.degradations, `${mapSetOptionalNullableGuard.name} symbolic`);
  assert.equal(nullableSet.ret?.kind, "num");
  assert.equal(nullableSet.ret?.t?.op, "ite");
  assert.equal(nullableSet.ret?.t?.kids?.[1]?.c, -1, "absent arm falls back");
  assert.equal(nullableSet.ret?.t?.kids?.[2]?.c, 7, "present arm sees the optional set mutation");
  assert.ok(isAbsenceCond(nullableSet.ret?.t?.kids?.[0]), "ite condition is the receiver absence (¬cond)");

  const memberRead = symbolicProbe(mapSetOptionalMemberReadBackGuard);
  noDegradations(memberRead.degradations, `${mapSetOptionalMemberReadBackGuard.name} symbolic`);
  assert.equal(memberRead.ret?.kind, "num");
  assert.equal(memberRead.ret?.t?.op, "ite");
  assert.equal(memberRead.ret?.t?.kids?.[1]?.c, -1, "absent arm falls back through the member receiver");
  assert.equal(memberRead.ret?.t?.kids?.[2]?.c, 7, "present arm reads the member Map mutation back");
  assert.ok(isAbsenceCond(memberRead.ret?.t?.kids?.[0]), "ite condition is the receiver absence (¬cond)");

  const memberField = symbolicProbe(mapSetOptionalMemberFieldRead);
  noDegradations(memberField.degradations, `${mapSetOptionalMemberFieldRead.name} symbolic`);
  assert.equal(memberField.ret?.kind, "num");
  assert.equal(memberField.ret?.t?.c, 1, "member optional set must not clobber the outer object binding");
});
