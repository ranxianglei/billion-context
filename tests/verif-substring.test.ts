/**
 * #9898 — verif translator String.prototype.substring semantics.
 *
 * The translator modeled substring with slice semantics: substring(4, 1)
 * folded to "" (real: "bcd") and substring(-1) to "f" (real: "abcdef").
 * JS substring clamps both indices to [0, length] and swaps when start > end;
 * slice keeps negative wrap-around and returns "" for start > end.
 *
 * Solver-free: only translateFunction probes + constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-substring.ts");

function probe(fn: string) {
  const ctx = newCtx();
  const { exec } = translateFunction({ file, function: fn, params: {}, ctx });
  const r = exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
  return (r.ret as { kind: "str"; t: { c?: number | string | boolean } }).t;
}

const constStr = (t: { c?: number | string | boolean }): string | undefined =>
  typeof t.c === "string" ? t.c : undefined;

test("verif #9898: substring swaps arguments when start > end", () => {
  assert.equal(constStr(probe("substringSwap")), "bcd");
});

test("verif #9898: substring clamps negative start to 0", () => {
  assert.equal(constStr(probe("substringNegative")), "abcdef");
});

test("verif #9898: substring with one argument runs to the end", () => {
  assert.equal(constStr(probe("substringOneArg")), "cdef");
});

test("verif #9898: substring clamps end to length", () => {
  assert.equal(constStr(probe("substringClampEnd")), "abcdef");
});

test("verif #9898: substring with start past length returns empty string", () => {
  assert.equal(constStr(probe("substringStartPastEnd")), "");
});

test("verif #9898: slice semantics unchanged", () => {
  assert.equal(constStr(probe("sliceNegative")), "ef");
  assert.equal(constStr(probe("sliceSwap")), "");
  assert.equal(constStr(probe("sliceOneArg")), "cdef");
});

test("verif #9898: non-numeric substring index degrades loudly", () => {
  const ctx = newCtx();
  const { exec } = translateFunction({ file, function: "substringNonNumeric", params: {}, ctx });
  const r = exec();
  assert.ok(
    r.degradations.some((d) => d.includes("substring")),
    `expected a substring degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "any", "degraded call yields an opaque value");
});

test("verif #9898: symbolic-index substring models or degrades", () => {
  const ctx = newCtx();
  const i = ctx.Real.const("i");
  const { exec } = translateFunction({
    file,
    function: "substringSymbolic",
    params: { i: { kind: "num", t: i } },
    ctx,
  });
  const r = exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  if (degradations.length > 0) return;
  assert.ok(r.ret && r.ret.kind === "str", "symbolic substring returns a string term");
  const t = (r.ret as { kind: "str"; t: { c?: number | string | boolean } }).t;
  assert.equal(typeof t.c, "undefined", "symbolic index yields a symbolic string term");
});

type Node = {
  op: string;
  c?: number | string | boolean;
  kids: readonly Node[];
};

function probeReceiver(fn: string, idx: Record<string, number> = {}) {
  const ctx = newCtx();
  const params: Record<string, SymVal> = { s: { kind: "str", t: ctx.String.const("s") } };
  for (const [name, value] of Object.entries(idx)) {
    params[name] = { kind: "num", t: ctx.Real.val(value) };
  }
  const r = translateFunction({
    file,
    function: fn,
    params,
    ctx,
  }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
  return { assumptions: r.assumptions.map(String), t: (r.ret as { kind: "str"; t: Node }).t };
}

function probeSymbolicIndices(fn: string, names: string[]) {
  const ctx = newCtx();
  const params: Record<string, SymVal> = { s: { kind: "str", t: ctx.String.const("s") } };
  for (const name of names) params[name] = { kind: "num", t: ctx.Real.const(name) };
  const r = translateFunction({
    file,
    function: fn,
    params,
    ctx,
  }).exec();
  assert.deepEqual(r.degradations.filter((d) => !d.startsWith("template")), []);
  assert.ok(r.ret && r.ret.kind === "str");
  return { assumptions: r.assumptions.map(String), expr: String((r.ret as { kind: "str"; t: Node }).t) };
}

test("verif #9898: fractional constant indices on symbolic receiver emit no assumptions and truncate", () => {
  const a = probeReceiver("substringFractionalStart");
  assert.deepEqual(a.assumptions, [], "fractional substring adds no domain assumptions");
  assert.equal(String(a.t), "(str.substr s 1 2)");

  const b = probeReceiver("substringFractionalBoth");
  assert.deepEqual(b.assumptions, []);
  assert.equal(String(b.t), "(str.substr s 1 3)");

  const c = probeReceiver("substringFractionalOneArg");
  assert.deepEqual(c.assumptions, []);
  for (let len = 0; len <= 6; len++) {
    const s = "abcdef".slice(0, len);
    assert.equal(evalTerm(c.t, "s", s), s.substring(1.9), `one-arg fractional on ${JSON.stringify(s)}`);
  }
});

test("verif #9898: negative constant indices clamp to 0 without assumptions", () => {
  const r = probeReceiver("substringNegativeStart");
  assert.deepEqual(r.assumptions, []);
  assert.equal(String(r.t), "(str.substr s 0 3)");
});

test("verif #9898: symbolic indices emit no is_int assumptions and stay domain-complete", () => {
  const one = probeSymbolicIndices("substringSymbolicStart", ["i"]);
  assert.deepEqual(one.assumptions, []);
  assert.ok(one.expr.includes("to_int i"), "Real index is truncated toward zero via to_int");
  assert.ok(!one.expr.includes("is_int"), "no is_int guard narrows the index domain");

  const two = probeSymbolicIndices("substringSymbolicBoth", ["i", "j"]);
  assert.deepEqual(two.assumptions, []);
  assert.ok(!two.expr.includes("is_int"));
});

test("verif #9898: NaN and infinities emit no assumptions and follow JS ToIntegerOrInfinity", () => {
  const nan = probeReceiver("substringSymbolicBoth", { i: Number.NaN, j: 2 });
  assert.deepEqual(nan.assumptions, []);
  assert.equal(String(nan.t), "(str.substr s 0 2)");

  const negInf = probeReceiver("substringSymbolicBoth", { i: -Infinity, j: 2 });
  assert.deepEqual(negInf.assumptions, []);
  assert.equal(String(negInf.t), "(str.substr s 0 2)");

  const posInf = probeReceiver("substringSymbolicBoth", { i: Infinity, j: 2 });
  assert.deepEqual(posInf.assumptions, []);

  const bothInf = probeReceiver("substringSymbolicBoth", { i: Infinity, j: -Infinity });
  assert.deepEqual(bothInf.assumptions, []);
});

function evalTerm(t: Node, receiver: string, sVal: string): string | number | boolean {
  if (t.kids.length === 0) {
    if (typeof t.c === "number") return t.c;
    if (typeof t.c === "string") return t.c;
    if (typeof t.c === "boolean") return t.c;
    if (t.op === receiver) return sVal;
    throw new Error(`unexpected leaf term: ${t.op}`);
  }
  if (t.op === "ite") {
    const c = evalTerm(t.kids[0]!, receiver, sVal);
    return evalTerm(t.kids[1 + (c === true ? 0 : 1)]!, receiver, sVal);
  }
  const fn = t.kids[0]!.op;
  const arg = (i: number) => evalTerm(t.kids[i + 1]!, receiver, sVal);
  if (fn === "str.len") return (arg(0) as string).length;
  if (fn === "str.substr") {
    const s = arg(0) as string;
    const off = arg(1) as number;
    const len = arg(2) as number;
    assert.ok(off >= 0, `modeled offset must be non-negative (got ${off})`);
    assert.ok(len >= 0, `modeled length must be non-negative (got ${len})`);
    return off >= s.length ? "" : s.slice(off, off + len);
  }
  if (fn === "<=") return (arg(0) as number) <= (arg(1) as number);
  if (fn === "-") return (arg(0) as number) - (arg(1) as number);
  throw new Error(`unexpected application: ${fn}`);
}

test("verif #9898: modeled substring matches real JS across lengths for constant indices", () => {
  const indexValues = [Number.NaN, -Infinity, -2.7, -1, -0.5, 0, 0.5, 1.5, 1.9, 2, 3, 4.1, 6, 10, Infinity];
  const pairs: [number, number][] = [
    [1.5, 3],
    [1.9, 4.1],
    [-2, 3],
    [Number.NaN, 2],
    [Infinity, -Infinity],
    [Infinity, 3],
    [10, 2],
    [-Infinity, 4.9],
    [0, 0],
    [4.9, 4.1],
  ];
  for (let k = 0; k < indexValues.length; k++) {
    pairs.push([indexValues[k]!, indexValues[(k * 7 + 3) % indexValues.length]!]);
  }
  for (const [i, j] of pairs) {
    const { t, assumptions } = probeReceiver("substringSymbolicBoth", { i, j });
    assert.deepEqual(assumptions, [], `no assumptions for substring(${i}, ${j})`);
    for (let len = 0; len <= 6; len++) {
      const s = "abcdef".slice(0, len);
      const expected = s.substring(i, j);
      const actual = evalTerm(t, "s", s);
      assert.equal(actual, expected, `substring(${i}, ${j}) on ${JSON.stringify(s)}`);
    }
  }
});
