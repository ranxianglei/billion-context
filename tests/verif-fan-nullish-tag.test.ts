/**
 * #10231 — symbolic fans (array symbolic index / object dynamic key) must
 * preserve undefined/null presence tags across multi-slot merges, and
 * value-context `&&`/`||` must keep the falsy operand's nullish value.
 *
 * Before the fix the scalar mergeVal branch dropped undefUnder/nullUnder on
 * the second fan layer: `a[i] === undefined` folded to const 1, `a[i] ?? -1`
 * folded to 30 at i=5, `o[k] ?? "MISSING"` folded to "A", and value-context
 * `x && 2` (x maybe-undefined) folded to 5 instead of undefined.
 *
 * Solver-free: translateFunction probes with a concrete term evaluator.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx, type Context, type Term } from "../verif/terms.js";
import * as fixture from "./fixtures/verif-fan-nullish-tag.js";

const file = resolve(import.meta.dirname, "fixtures/verif-fan-nullish-tag.ts");

type JsVal = string | number | boolean | undefined | null;

function evalTerm(t: Term, env: Record<string, JsVal>): JsVal {
  if (t.c !== undefined) return t.c;
  if (t.kids.length === 0) {
    if (t.op in env) return env[t.op];
    throw new Error(`unbound term ${t.op}`);
  }
  if (t.op === "ite") {
    return evalTerm(t.kids[0]!, env) ? evalTerm(t.kids[1]!, env) : evalTerm(t.kids[2]!, env);
  }
  const f = t.kids[0]!.c ?? t.kids[0]!.op;
  if (t.op === "app1") {
    const a = evalTerm(t.kids[1]!, env);
    if (f === "not") return !a;
    throw new Error(`app1 ${String(f)}`);
  }
  if (t.op === "app2") {
    const a = evalTerm(t.kids[1]!, env);
    const b = evalTerm(t.kids[2]!, env);
    switch (f) {
      case "=": return a === b;
      case "distinct": return a !== b;
      case "and": return Boolean(a) && Boolean(b);
      case "or": return Boolean(a) || Boolean(b);
      case "xor": return Boolean(a) !== Boolean(b);
      case "str.++": return String(a) + String(b);
      default: throw new Error(`app2 ${String(f)}`);
    }
  }
  throw new Error(`op ${t.op}`);
}

function evalSymVal(v: SymVal, env: Record<string, JsVal>): JsVal {
  const u = (v as { undefUnder?: Term }).undefUnder;
  if (u && evalTerm(u, env)) return undefined;
  const n = (v as { nullUnder?: Term }).nullUnder;
  if (n && evalTerm(n, env)) return null;
  switch (v.kind) {
    case "str": return evalTerm(v.t, env);
    case "num": return evalTerm(v.t, env);
    case "bool": return evalTerm(v.t, env);
    case "undef": return undefined;
    case "null": return null;
    default: throw new Error(`non-concrete value kind ${v.kind}`);
  }
}

function probe(fn: string, params: (ctx: Context) => Record<string, SymVal>) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  assert.ok(r.ret, `${fn} exposes a return value`);
  return r;
}

const numParams = (name: string) => (ctx: Context): Record<string, SymVal> =>
  ({ [name]: { kind: "num", t: ctx.Real.const(name) } });
const strParams = (name: string) => (ctx: Context): Record<string, SymVal> =>
  ({ [name]: { kind: "str", t: ctx.String.const(name) } });
const boolParams = (name: string) => (ctx: Context): Record<string, SymVal> =>
  ({ [name]: { kind: "bool", t: ctx.Bool.const(name) } });

const FIXTURE_MAP = {
  byRaw: { r1: "m1", r2: "m2" },
  byRef: { m1: "r1", m2: "r2" },
};

const mapParams = (ctx: Context): Record<string, SymVal> => {
  const rec = (entries: [string, string][]) => ({
    kind: "obj" as const,
    fields: new Map<string, SymVal>(entries.map(([k, v]) => [k, { kind: "str" as const, t: ctx.String.val(v) } as SymVal])),
  });
  return {
    map: {
      kind: "obj",
      fields: new Map<string, SymVal>([
        ["byRaw", rec([["r1", "m1"], ["r2", "m2"]])],
        ["byRef", rec([["m1", "r1"], ["m2", "r2"]])],
      ]),
    },
    rawId: { kind: "str", t: ctx.String.const("rawId") },
    ref: { kind: "str", t: ctx.String.const("ref") },
  };
};

test("verif #10231 F1: array symbolic index `=== undefined` keeps the miss arm", () => {
  const r = probe("arrayFanUndefCheck", numParams("i"));
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret!.kind, "num");
  for (const i of [-1, 0, 1, 2, 3, 5]) {
    assert.equal(
      evalSymVal(r.ret!, { i }),
      fixture.arrayFanUndefCheck(i),
      `oracle i=${i}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { i: 0 }), 1);
  assert.equal(evalSymVal(r.ret!, { i: 5 }), -1);
});

test("verif #10231 F1: array symbolic index `??` uses the fallback on out-of-range", () => {
  const r = probe("arrayFanNullishCoalesce", numParams("i"));
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret!.kind, "num");
  for (const i of [-1, 0, 1, 2, 3, 5]) {
    assert.equal(
      evalSymVal(r.ret!, { i }),
      fixture.arrayFanNullishCoalesce(i),
      `oracle i=${i}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { i: 1 }), 20);
  assert.equal(evalSymVal(r.ret!, { i: 5 }), -1);
});

test("verif #10231 F1: object dynamic key `??` uses the fallback on a missing key", () => {
  const r = probe("objectFanNullishCoalesce", strParams("k"));
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret!.kind, "str");
  for (const k of ["a", "b", "zz", ""]) {
    assert.equal(
      evalSymVal(r.ret!, { k }),
      fixture.objectFanNullishCoalesce(k),
      `oracle k=${k}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { k: "a" }), "A");
  assert.equal(evalSymVal(r.ret!, { k: "zz" }), "MISSING");
});

test("verif #10231 F1: object dynamic key `=== undefined` is symbolic", () => {
  const r = probe("objectFanUndefCheck", strParams("k"));
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret!.kind, "bool");
  for (const k of ["a", "b", "zz", ""]) {
    assert.equal(
      evalSymVal(r.ret!, { k }),
      fixture.objectFanUndefCheck(k),
      `oracle k=${k}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { k: "b" }), false);
  assert.equal(evalSymVal(r.ret!, { k: "zz" }), true);
});

test("verif #10231 F2: value-context `x && 2` returns undefined when x is undefined", () => {
  const r = probe("valueContextAndUndef", boolParams("c"));
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret!.kind, "num");
  for (const c of [true, false]) {
    assert.equal(
      evalSymVal(r.ret!, { c }),
      fixture.valueContextAndUndef(c),
      `oracle c=${c}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { c: true }), undefined);
  assert.equal(evalSymVal(r.ret!, { c: false }), 2);
});

test("verif #10231 F2: value-context `x && 2` returns null when x is null", () => {
  const r = probe("valueContextAndNull", boolParams("c"));
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret!.kind, "num");
  for (const c of [true, false]) {
    assert.equal(
      evalSymVal(r.ret!, { c }),
      fixture.valueContextAndNull(c),
      `oracle c=${c}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { c: true }), null);
  assert.equal(evalSymVal(r.ret!, { c: false }), 2);
});

test("verif #10231 F2: value-context string `s && \"yes\"` returns undefined when s is undefined", () => {
  const r = probe("valueContextAndString", boolParams("c"));
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret!.kind, "str");
  for (const c of [true, false]) {
    assert.equal(
      evalSymVal(r.ret!, { c }),
      fixture.valueContextAndString(c),
      `oracle c=${c}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { c: true }), undefined);
  assert.equal(evalSymVal(r.ret!, { c: false }), "yes");
});

test("verif #10231 F2 negative control: value-context `x || 1` stays correct", () => {
  const r = probe("valueContextOrUndef", boolParams("c"));
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret!.kind, "num");
  for (const c of [true, false]) {
    assert.equal(
      evalSymVal(r.ret!, { c }),
      fixture.valueContextOrUndef(c),
      `oracle c=${c}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { c: true }), 1);
  assert.equal(evalSymVal(r.ret!, { c: false }), 5);
});

test("verif #10231 F5: refForRaw `map.byRaw[rawId] ?? null` returns null on miss", () => {
  const r = probe("refForRawGuard", mapParams);
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret!.kind, "str");
  for (const rawId of ["r1", "r2", "zz", ""]) {
    assert.equal(
      evalSymVal(r.ret!, { rawId }),
      fixture.refForRawGuard(FIXTURE_MAP, rawId),
      `oracle rawId=${rawId}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { rawId: "r1" }), "m1");
  assert.equal(evalSymVal(r.ret!, { rawId: "zz" }), null);
});

test("verif #10231 F5: rawForRef `map.byRef[ref] ?? null` returns null on miss", () => {
  const r = probe("rawForRefGuard", mapParams);
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret!.kind, "str");
  for (const ref of ["m1", "m2", "zz", ""]) {
    assert.equal(
      evalSymVal(r.ret!, { ref }),
      fixture.rawForRefGuard(FIXTURE_MAP, ref),
      `oracle ref=${ref}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { ref: "m1" }), "r1");
  assert.equal(evalSymVal(r.ret!, { ref: "zz" }), null);
});
