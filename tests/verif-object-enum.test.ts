/**
 * #10111 — Object.keys/values/entries ignore conditional property presence.
 *
 * Enumeration must honor the presence map: `delete` marks a key definitely
 * absent (dropped from keys/values/entries), branch-merged adds/deletes make
 * membership conditional (the key list is an ite over presence guards, never
 * a constant wrong count), and too many conditional fields degrade loudly.
 * Plain literal objects are unchanged.
 *
 * Solver-free: only translateFunction probes + term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-object-enum.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op?: string; c?: number | string | boolean; kids?: readonly Node[]; toString(): string };
type TermVal = SymVal & { t?: Node };

function probe(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  return { ctx, ret: r.ret as TermVal | null, degradations: r.degradations };
}

function flag(ctx: Ctx, v: boolean) {
  return { c: { kind: "bool", t: ctx.Bool.val(v) } as SymVal };
}

function assertNoDegradations(degradations: string[], label: string): void {
  assert.deepEqual(degradations, [], `${label}: no degradations (got: ${degradations.join("; ")})`);
}

test("verif #10111: conditional add enumerates through the presence guard", () => {
  const sym = probe("conditionalAddLen", (ctx) => ({ c: { kind: "bool", t: ctx.Bool.const("c") } }));
  assertNoDegradations(sym.degradations, "conditional add keys");
  assert.equal(sym.ret?.kind, "num");
  assert.equal(sym.ret?.t?.c, undefined, "symbolic presence must not fold to a constant count");
  assert.equal(sym.ret?.t?.op, "ite");
  assert.equal(sym.ret?.t?.kids?.[1]?.c, 2, "c true branch has both keys");
  assert.equal(sym.ret?.t?.kids?.[2]?.c, 1, "c false branch has only the definite key");

  const on = probe("conditionalAddLen", (ctx) => flag(ctx, true));
  assert.equal(on.ret?.t?.c, 2, "c = true: two keys");
  const off = probe("conditionalAddLen", (ctx) => flag(ctx, false));
  assert.equal(off.ret?.t?.c, 1, "c = false: one key");
});

test("verif #10111: first key is stable under a conditional later add", () => {
  const r = probe("conditionalAddFirstKey", (ctx) => ({ c: { kind: "bool", t: ctx.Bool.const("c") } }));
  assertNoDegradations(r.degradations, "conditional add first key");
  assert.equal(r.ret?.kind, "str");
  assert.equal(r.ret?.t?.c, "a", "insertion order keeps a first");
});

test("verif #10111: values and entries honor conditional presence too", () => {
  for (const fn of ["conditionalAddValuesLen", "conditionalAddEntriesLen"]) {
    const sym = probe(fn, (ctx) => ({ c: { kind: "bool", t: ctx.Bool.const("c") } }));
    assertNoDegradations(sym.degradations, fn);
    assert.equal(sym.ret?.kind, "num", fn);
    assert.equal(sym.ret?.t?.c, undefined, `${fn}: no constant wrong count`);
    assert.equal(sym.ret?.t?.op, "ite", fn);
    assert.equal(sym.ret?.t?.kids?.[1]?.c, 2, `${fn}: on branch has two entries`);
    assert.equal(sym.ret?.t?.kids?.[2]?.c, 1, `${fn}: off branch has one entry`);

    const on = probe(fn, (ctx) => flag(ctx, true));
    assert.equal(on.ret?.t?.c, 2, `${fn}: c = true`);
    const off = probe(fn, (ctx) => flag(ctx, false));
    assert.equal(off.ret?.t?.c, 1, `${fn}: c = false`);
  }
});

test("verif #10111: delete drops the key from enumeration", () => {
  const keys = probe("deleteExistingLen");
  assertNoDegradations(keys.degradations, "delete keys");
  assert.equal(keys.ret?.kind, "num");
  assert.equal(keys.ret?.t?.c, 1, "deleted key is not enumerated");
  const values = probe("deleteExistingValuesLen");
  assertNoDegradations(values.degradations, "delete values");
  assert.equal(values.ret?.t?.c, 1, "deleted key's value is not enumerated");
});

test("verif #10111: conditional delete keeps the key only on the surviving path", () => {
  const sym = probe("conditionalDeleteLen", (ctx) => ({ c: { kind: "bool", t: ctx.Bool.const("c") } }));
  assertNoDegradations(sym.degradations, "conditional delete");
  assert.equal(sym.ret?.kind, "num");
  assert.equal(sym.ret?.t?.c, undefined, "conditional delete must not fold");
  assert.equal(sym.ret?.t?.op, "ite");
  const on = probe("conditionalDeleteLen", (ctx) => flag(ctx, true));
  assert.equal(on.ret?.t?.c, 1, "c = true: b deleted");
  const off = probe("conditionalDeleteLen", (ctx) => flag(ctx, false));
  assert.equal(off.ret?.t?.c, 2, "c = false: b still present");
});

test("verif #10111: delete then re-add restores the key", () => {
  const len = probe("deleteThenReaddLen");
  assertNoDegradations(len.degradations, "delete then re-add length");
  assert.equal(len.ret?.t?.c, 2, "re-added key is enumerated again");
  const val = probe("deleteThenReaddValue");
  assertNoDegradations(val.degradations, "delete then re-add value");
  assert.equal(val.ret?.t?.c, 5, "re-added value visible through values()");
});

test("verif #10111: plain literal objects enumerate unchanged", () => {
  const keys = probe("plainKeysLen");
  assertNoDegradations(keys.degradations, "plain keys");
  assert.equal(keys.ret?.t?.c, 2);
  const val = probe("plainValuesSecond");
  assertNoDegradations(val.degradations, "plain values");
  assert.equal(val.ret?.t?.c, 2);
  const entries = probe("plainEntriesLen");
  assertNoDegradations(entries.degradations, "plain entries");
  assert.equal(entries.ret?.t?.c, 2);
});

test("verif #10111: too many conditional fields degrade loudly", () => {
  const r = probe("overLimitKeys", (ctx) => ({
    a: { kind: "bool", t: ctx.Bool.const("a") },
    b: { kind: "bool", t: ctx.Bool.const("b") },
    c: { kind: "bool", t: ctx.Bool.const("c") },
    d: { kind: "bool", t: ctx.Bool.const("d") },
    e: { kind: "bool", t: ctx.Bool.const("e") },
  }));
  assert.equal(r.ret?.kind, "any", "must degrade instead of enumerating a constant wrong count");
  assert.ok(
    r.degradations.some((d) => d.includes("Object.keys with symbolic field presence")),
    `expected loud presence degradation, got: ${r.degradations.join("; ")}`,
  );
});
