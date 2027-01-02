/**
 * #10195 — static member read on an object with symbolic-key bindings.
 *
 * `const o = {}; o[k] = v; return o.a` must not fold to a constant
 * `undefined`: the read is `v` when k === "a" and `undefined` otherwise.
 * Shapes the scalar/tag model cannot represent exactly must degrade LOUDLY
 * (recorded degradation + `any`), never fold a wrong constant.
 *
 * Solver-free: translateFunction probes with a concrete term evaluator.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx, type Context, type Term } from "../verif/terms.js";
import * as fixture from "./fixtures/verif-symbolic-key-read.js";

const file = resolve(import.meta.dirname, "fixtures/verif-symbolic-key-read.ts");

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

const strParams = (...names: string[]) => (ctx: Context): Record<string, SymVal> =>
  Object.fromEntries(names.map((n) => [n, { kind: "str", t: ctx.String.const(n) } as SymVal]));

test("verif #10195: static read after symbolic-key write depends on the key", () => {
  const r = probe("symKeyWriteStaticRead", strParams("k", "v"));
  assert.deepEqual(r.degradations, []);
  for (const k of ["a", "b"]) {
    for (const v of ["val", "zz"]) {
      const env = { k, v };
      assert.equal(evalSymVal(r.ret!, env), fixture.symKeyWriteStaticRead(k, v), `oracle k=${k} v=${v}`);
    }
  }
  assert.equal(evalSymVal(r.ret!, { k: "a", v: "val" }), "val");
  assert.equal(evalSymVal(r.ret!, { k: "b", v: "val" }), undefined);
});

test("verif #10195: the guard uses the read field name, not a hardcoded key", () => {
  const r = probe("symKeyWriteStaticReadOther", strParams("k", "v"));
  assert.deepEqual(r.degradations, []);
  assert.equal(evalSymVal(r.ret!, { k: "b", v: "val" }), "val");
  assert.equal(evalSymVal(r.ret!, { k: "a", v: "val" }), undefined);
  assert.equal(evalSymVal(r.ret!, { k: "a", v: "val" }), fixture.symKeyWriteStaticReadOther("a", "val"));
});

test("verif #10195: `o.a === undefined` consults the symbolic-key guard", () => {
  const r = probe("symKeyWriteStaticReadUndefCheck", strParams("k"));
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret!.kind, "bool");
  for (const k of ["a", "b"]) {
    assert.equal(evalSymVal(r.ret!, { k }), fixture.symKeyWriteStaticReadUndefCheck(k), `oracle k=${k}`);
  }
  assert.equal(evalSymVal(r.ret!, { k: "a" }), false);
  assert.equal(evalSymVal(r.ret!, { k: "b" }), true);
});

test("verif #10195: guarded branch reading the symbolic-key field", () => {
  const r = probe("symKeyWriteStaticReadValue", strParams("k"));
  assert.deepEqual(r.degradations, []);
  for (const k of ["a", "b"]) {
    assert.equal(evalSymVal(r.ret!, { k }), fixture.symKeyWriteStaticReadValue(k), `oracle k=${k}`);
  }
  assert.equal(evalSymVal(r.ret!, { k: "a" }), "v");
  assert.equal(evalSymVal(r.ret!, { k: "b" }), "none");
});

test("verif #10195: two symbolic-key writes layer in write order", () => {
  const r = probe("symKeyWriteTwoKeysRead", strParams("k1", "k2", "v", "w"));
  assert.deepEqual(r.degradations, []);
  const keys = ["a", "b"];
  for (const k1 of keys) {
    for (const k2 of keys) {
      for (const v of ["v1", "v2"]) {
        for (const w of ["w1", "w2"]) {
          const env = { k1, k2, v, w };
          assert.equal(
            evalSymVal(r.ret!, env),
            fixture.symKeyWriteTwoKeysRead(k1, k2, v, w),
            `oracle k1=${k1} k2=${k2} v=${v} w=${w}`,
          );
        }
      }
    }
  }
});

test("verif #10195: symbolic-key write over a concrete field merges both layers", () => {
  const r = probe("symKeyWriteOverwriteBase", strParams("k", "v"));
  assert.deepEqual(r.degradations, []);
  for (const k of ["a", "b"]) {
    const env = { k, v: "new" };
    assert.equal(evalSymVal(r.ret!, env), fixture.symKeyWriteOverwriteBase(k, "new"), `oracle k=${k}`);
  }
  assert.equal(evalSymVal(r.ret!, { k: "a", v: "new" }), "new");
  assert.equal(evalSymVal(r.ret!, { k: "b", v: "new" }), "base");
});

test("verif #10195: concrete-key and field-only controls stay exact", () => {
  const constKey = probe("symKeyWriteConstKeyControl", () => ({}));
  assert.deepEqual(constKey.degradations, []);
  assert.equal(evalSymVal(constKey.ret!, {}), "v");

  const noSym = probe("symKeyWriteNoSymFieldsControl", () => ({}));
  assert.deepEqual(noSym.degradations, []);
  assert.equal(evalSymVal(noSym.ret!, {}), "x");
});

test("verif #10195: tagged symbolic-key value keeps the undefined guard", () => {
  const params = (ctx: Context) => ({
    k: { kind: "str", t: ctx.String.const("k") } as SymVal,
    c: { kind: "bool", t: ctx.Bool.const("c") } as SymVal,
  });
  const r = probe("symKeyWriteTaggedValue", params);
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret!.kind, "bool");
  for (const k of ["a", "b"]) {
    for (const c of [true, false]) {
      assert.equal(evalSymVal(r.ret!, { k, c }), fixture.symKeyWriteTaggedValue(k, c), `oracle k=${k} c=${c}`);
    }
  }
  assert.equal(evalSymVal(r.ret!, { k: "a", c: true }), false);
  assert.equal(evalSymVal(r.ret!, { k: "a", c: false }), true);
  assert.equal(evalSymVal(r.ret!, { k: "b", c: true }), true);
});

test("verif #10195: unrepresentable merged shapes degrade loudly (mixed kinds)", () => {
  const r = probe("symKeyWriteMixedKind", strParams("k"));
  assert.equal(r.ret!.kind, "any");
  assert.ok(
    r.degradations.some((d) => d.includes("symbolic-key read .a")),
    `expected symbolic-key read degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
});

test("verif #10195: unrepresentable merged shapes degrade loudly (object value)", () => {
  const r = probe("symKeyWriteObjectValue", strParams("k"));
  assert.equal(r.ret!.kind, "any");
  assert.ok(
    r.degradations.some((d) => d.includes("symbolic-key read .a")),
    `expected symbolic-key read degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
});

test("verif #10195: unrepresentable merged shapes degrade loudly (null value)", () => {
  const r = probe("symKeyWriteNullValue", strParams("k"));
  assert.equal(r.ret!.kind, "any");
  assert.ok(
    r.degradations.some((d) => d.includes("symbolic-key read .a")),
    `expected symbolic-key read degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
});

test("verif #10195: concrete property write after symbolic-key write wins", () => {
  const r = probe("symKeyConcreteWriteAfterSymbolic", strParams("k", "v", "w"));
  assert.deepEqual(r.degradations, []);
  for (const k of ["a", "b"]) {
    for (const v of ["v1", "v2"]) {
      for (const w of ["w1", "w2"]) {
        const env = { k, v, w };
        assert.equal(
          evalSymVal(r.ret!, env),
          fixture.symKeyConcreteWriteAfterSymbolic(k, v, w),
          `oracle k=${k} v=${v} w=${w}`,
        );
      }
    }
  }
  assert.equal(evalSymVal(r.ret!, { k: "a", v: "v1", w: "w1" }), "w1");
});

test("verif #10195: concrete property write shadows only the written name", () => {
  const r = probe("symKeyConcreteWriteOtherRead", strParams("k", "v", "w"));
  assert.deepEqual(r.degradations, []);
  for (const k of ["a", "b", "c"]) {
    const env = { k, v: "v1", w: "w1" };
    assert.equal(
      evalSymVal(r.ret!, env),
      fixture.symKeyConcreteWriteOtherRead(k, "v1", "w1"),
      `oracle k=${k}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { k: "b", v: "v1", w: "w1" }), "v1");
  assert.equal(evalSymVal(r.ret!, { k: "a", v: "v1", w: "w1" }), undefined);
});

test("verif #10195: concrete property delete after symbolic-key write wins", () => {
  const r = probe("symKeyDeleteAfterSymbolic", strParams("k", "v"));
  assert.deepEqual(r.degradations, []);
  for (const k of ["a", "b"]) {
    const env = { k, v: "v1" };
    assert.equal(
      evalSymVal(r.ret!, env),
      fixture.symKeyDeleteAfterSymbolic(k, "v1"),
      `oracle k=${k}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { k: "a", v: "v1" }), undefined);
});

test("verif #10195: concrete property delete shadows only the deleted name", () => {
  const r = probe("symKeyDeleteOtherRead", strParams("k", "v"));
  assert.deepEqual(r.degradations, []);
  for (const k of ["a", "b", "c"]) {
    const env = { k, v: "v1" };
    assert.equal(
      evalSymVal(r.ret!, env),
      fixture.symKeyDeleteOtherRead(k, "v1"),
      `oracle k=${k}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { k: "b", v: "v1" }), "v1");
  assert.equal(evalSymVal(r.ret!, { k: "a", v: "v1" }), undefined);
});

test("verif #10195: two symbolic writes then concrete write folds the concrete value", () => {
  const r = probe("symKeyTwoSymbolicConcreteWrite", strParams("k1", "k2", "v", "w", "z"));
  assert.deepEqual(r.degradations, []);
  for (const k1 of ["a", "b"]) {
    for (const k2 of ["a", "b"]) {
      const env = { k1, k2, v: "v1", w: "w1", z: "z1" };
      assert.equal(
        evalSymVal(r.ret!, env),
        fixture.symKeyTwoSymbolicConcreteWrite(k1, k2, "v1", "w1", "z1"),
        `oracle k1=${k1} k2=${k2}`,
      );
    }
  }
  assert.equal(evalSymVal(r.ret!, { k1: "a", k2: "a", v: "v1", w: "w1", z: "z1" }), "z1");
});

test("verif #10195: const-key write after symbolic-key write keeps other symbolic bindings", () => {
  const r = probe("symKeyConstKeyWriteAfterSymbolic", strParams("k", "v", "w"));
  assert.deepEqual(r.degradations, []);
  for (const k of ["a", "b", "c"]) {
    const env = { k, v: "v1", w: "w1" };
    assert.equal(
      evalSymVal(r.ret!, env),
      fixture.symKeyConstKeyWriteAfterSymbolic(k, "v1", "w1"),
      `oracle k=${k}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { k: "b", v: "v1", w: "w1" }), "v1");
  assert.equal(evalSymVal(r.ret!, { k: "a", v: "v1", w: "w1" }), undefined);
});

test("verif #10195: const-key write after symbolic-key write shadows the written name", () => {
  const r = probe("symKeyConstKeyWriteReadWritten", strParams("k", "v", "w"));
  assert.deepEqual(r.degradations, []);
  for (const k of ["a", "b"]) {
    const env = { k, v: "v1", w: "w1" };
    assert.equal(
      evalSymVal(r.ret!, env),
      fixture.symKeyConstKeyWriteReadWritten(k, "v1", "w1"),
      `oracle k=${k}`,
    );
  }
  assert.equal(evalSymVal(r.ret!, { k: "a", v: "v1", w: "w1" }), "w1");
});

test("verif #10195: symbolic-key delete after symbolic-key write gates the matching slot", () => {
  const r = probe("symKeySymbolicDeleteAfterSymbolic", strParams("k1", "k2", "v"));
  assert.deepEqual(r.degradations, []);
  for (const k1 of ["a", "b"]) {
    for (const k2 of ["a", "b"]) {
      const env = { k1, k2, v: "v1" };
      assert.equal(
        evalSymVal(r.ret!, env),
        fixture.symKeySymbolicDeleteAfterSymbolic(k1, k2, "v1"),
        `oracle k1=${k1} k2=${k2}`,
      );
    }
  }
  assert.equal(evalSymVal(r.ret!, { k1: "a", k2: "b", v: "v1" }), "v1");
  assert.equal(evalSymVal(r.ret!, { k1: "a", k2: "a", v: "v1" }), undefined);
});

test("verif #10195: fixture exports are all wired into the suite", () => {
  const names = Object.keys(fixture).sort();
  assert.deepEqual(names, [
    "symKeyConcreteWriteAfterSymbolic",
    "symKeyConcreteWriteOtherRead",
    "symKeyConstKeyWriteAfterSymbolic",
    "symKeyConstKeyWriteReadWritten",
    "symKeyDeleteAfterSymbolic",
    "symKeyDeleteOtherRead",
    "symKeySymbolicDeleteAfterSymbolic",
    "symKeyTwoSymbolicConcreteWrite",
    "symKeyWriteConstKeyControl",
    "symKeyWriteMixedKind",
    "symKeyWriteNoSymFieldsControl",
    "symKeyWriteNullValue",
    "symKeyWriteObjectValue",
    "symKeyWriteOverwriteBase",
    "symKeyWriteStaticRead",
    "symKeyWriteStaticReadOther",
    "symKeyWriteStaticReadUndefCheck",
    "symKeyWriteStaticReadValue",
    "symKeyWriteTaggedValue",
    "symKeyWriteTwoKeysRead",
  ]);
  for (const name of names) assert.equal(typeof (fixture as Record<string, unknown>)[name], "function");
});
