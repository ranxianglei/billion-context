/**
 * #10110 — verif translator Array.prototype.sort is in-place.
 *
 * JS sort mutates the receiver in place (aliases see the sorted array) and
 * returns it. The old rank model returned a fresh array and never wrote back,
 * so `const a=[3,1,2]; a.sort((x,y)=>x-y); return a[0]` folded 3 (real 1) with
 * zero degradations. Constant elements + a concrete-result comparator sort
 * exactly; symbolic elements and/or symbolic length fall back to the rank
 * model (fixed direction + in-place write-back) with no degradations.
 *
 * Solver-free: translateFunction probes + constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-array-sort.ts");

type Ctx = ReturnType<typeof newCtx>;
type NumTerm = { c?: number; toString(): string };

type ExecResult = {
  ret: SymVal;
  assumptions: unknown[];
  degradations: string[];
};

function execFn(fn: string, params: (ctx: Ctx) => Record<string, SymVal> = () => ({})): ExecResult {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.ok(r.ret, `${fn} returns a value`);
  return { ret: r.ret, assumptions: r.assumptions, degradations };
}

function probe(fn: string, params: (ctx: Ctx) => Record<string, SymVal> = () => ({})): SymVal {
  const r = execFn(fn, params);
  assert.deepEqual(r.degradations, [], `no degradations expected for ${fn} (got: ${r.degradations.join("; ")})`);
  return r.ret;
}

function constNum(v: SymVal, label: string): number {
  assert.equal(v.kind, "num", `${label} returns a number term`);
  const t = (v as { kind: "num"; t: NumTerm }).t;
  assert.equal(typeof t.c, "number", `${label} folds to a numeric constant (got ${String(t)})`);
  return t.c as number;
}

function constStr(v: SymVal, label: string): string {
  assert.equal(v.kind, "str", `${label} returns a string term`);
  const t = (v as { kind: "str"; t: { c?: string } }).t;
  assert.equal(typeof t.c, "string", `${label} folds to a string constant (got ${String(t)})`);
  return t.c as string;
}

test("verif #10110: constant sort writes back to the receiver", () => {
  assert.equal(constNum(probe("sortAscResult"), "sortAscResult"), 1);
  assert.equal(constNum(probe("sortNumericAsc"), "sortNumericAsc"), 123);
  assert.equal(constNum(probe("sortNumericDesc"), "sortNumericDesc"), 321);
});

test("verif #10110: string comparator sort orders constants", () => {
  const v = probe("sortStrings");
  assert.equal(constStr(v, "sortStrings"), "abc");
});

test("verif #10110: sort returns the receiver array with its sorted contents", () => {
  const v = probe("sortReturnIdentity");
  assert.equal(constNum(v, "sortReturnIdentity"), 1133);
});

test("verif #10110: nested property receiver chain is written back", () => {
  assert.equal(constNum(probe("sortNestedField"), "sortNestedField"), 103);
});

test("verif #10110: empty and single-element arrays stay unchanged without comparator calls", () => {
  const empty = probe("sortEmpty");
  assert.equal(constNum(empty, "sortEmpty"), 0);
  const single = probe("sortSingle");
  assert.equal(constNum(single, "sortSingle"), 71);
});

test("verif #10110: symbolic comparator degrades loudly", () => {
  const r = execFn("sortSymbolicComparator", (ctx) => ({ c: { kind: "num", t: ctx.Real.const("c") } }));
  assert.ok(
    r.degradations.some((d) => d.includes("sort comparator non-constant")),
    `expected loud sort comparator degradation (got: ${r.degradations.join("; ")})`,
  );
});

test("verif #10110: symbolic elements use the rank model with correct direction", () => {
  const ints = execFn("sortSymbolicElements", (ctx) => ({
    a: {
      kind: "arr",
      elems: [
        { kind: "num", t: ctx.Int.val(3) },
        { kind: "num", t: ctx.Int.val(1) },
      ],
      len: ctx.Real.val(2),
    },
  }));
  assert.deepEqual(ints.degradations, []);
  assert.equal(constNum(ints.ret, "sortSymbolicElements([Int 3, Int 1])"), 1);

  const reversed = execFn("sortSymbolicElements", (ctx) => ({
    a: {
      kind: "arr",
      elems: [
        { kind: "num", t: ctx.Real.val(1) },
        { kind: "num", t: ctx.Real.val(3) },
      ],
      len: ctx.Real.val(2),
    },
  }));
  assert.deepEqual(reversed.degradations, []);
  assert.equal(constNum(reversed.ret, "sortSymbolicElements([1, 3])"), 1);

  const sym = execFn("sortSymbolicElements", (ctx) => ({
    a: {
      kind: "arr",
      elems: [
        { kind: "num", t: ctx.Real.const("x") },
        { kind: "num", t: ctx.Real.const("y") },
      ],
      len: ctx.Real.val(2),
    },
  }));
  assert.deepEqual(sym.degradations, []);
  assert.equal(sym.ret.kind, "num");
  const term = (sym.ret as { kind: "num"; t: NumTerm }).t;
  assert.equal(term.c, undefined, "symbolic element sort yields a symbolic term");
  assert.match(String(term), /ite/, "rank model selects the sorted slot via ite");
});

test("verif #10110: symbolic element rank model honors descending comparators and aliases", () => {
  const desc = execFn("sortSymbolicElementsDesc", (ctx) => ({
    a: {
      kind: "arr",
      elems: [
        { kind: "num", t: ctx.Int.val(3) },
        { kind: "num", t: ctx.Int.val(1) },
      ],
      len: ctx.Real.val(2),
    },
  }));
  assert.deepEqual(desc.degradations, []);
  assert.equal(constNum(desc.ret, "sortSymbolicElementsDesc([Int 3, Int 1])"), 3);

  const alias = execFn("sortSymbolicElementsAlias", (ctx) => ({
    a: {
      kind: "arr",
      elems: [
        { kind: "num", t: ctx.Int.val(3) },
        { kind: "num", t: ctx.Int.val(1) },
      ],
      len: ctx.Real.val(2),
    },
  }));
  assert.deepEqual(alias.degradations, []);
  assert.equal(constNum(alias.ret, "sortSymbolicElementsAlias([Int 3, Int 1])"), 1);
});

test("verif #10110: symbolic-length array uses the rank model with length guards", () => {
  const r = execFn("sortSymbolicLength", (ctx) => ({
    a: {
      kind: "arr",
      elems: [
        { kind: "num", t: ctx.Real.val(3) },
        { kind: "num", t: ctx.Real.val(1) },
        { kind: "num", t: ctx.Real.val(2) },
      ],
      len: ctx.Real.const("n"),
    },
  }));
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret.kind, "num");
  const term = (r.ret as { kind: "num"; t: NumTerm }).t;
  assert.equal(term.c, undefined, "symbolic length yields a symbolic term");
  assert.match(String(term), /\bn\b/, "term depends on the symbolic length n");
  assert.match(String(term), /ite/, "length guards select the sorted slot via ite");
});

test("verif #10110: symbolic length with symbolic elements uses the rank model", () => {
  const r = execFn("sortSymbolicLength", (ctx) => ({
    a: {
      kind: "arr",
      elems: [
        { kind: "num", t: ctx.Real.const("x") },
        { kind: "num", t: ctx.Real.const("y") },
      ],
      len: ctx.Real.const("n"),
    },
  }));
  assert.deepEqual(r.degradations, []);
  assert.equal(r.ret.kind, "num");
  const term = (r.ret as { kind: "num"; t: NumTerm }).t;
  assert.equal(term.c, undefined, "symbolic length + elements yields a symbolic term");
  assert.match(String(term), /\bn\b/);
  assert.match(String(term), /ite/);
});

test("verif #10110: missing comparator degrades loudly", () => {
  const r = execFn("sortNoComparator");
  assert.ok(
    r.degradations.some((d) => d.includes("sort without function comparator")),
    `expected loud missing-comparator degradation (got: ${r.degradations.join("; ")})`,
  );
});

test("verif #10110: value alias observes the sorted receiver", () => {
  assert.equal(constNum(probe("sortValueAlias"), "sortValueAlias"), 1);
});

test("verif #10110: unmodeled slots degrade loudly", () => {
  const r = execFn("sortUnmodeledSlots", (ctx) => ({
    a: {
      kind: "arr",
      elems: [
        { kind: "num", t: ctx.Real.val(3) },
        { kind: "num", t: ctx.Real.val(1) },
      ],
      len: ctx.Real.val(4),
    },
  }));
  assert.ok(
    r.degradations.some((d) => d.includes("sort with unmodeled slots")),
    `expected loud unmodeled-slots degradation (got: ${r.degradations.join("; ")})`,
  );
});

test("verif #10110: element-middle receiver chain degrades loudly", () => {
  const r = execFn("sortElementMiddleChain");
  assert.ok(
    r.degradations.some((d) => d.includes("sort receiver chain not rebuildable")),
    `expected loud not-rebuildable degradation (got: ${r.degradations.join("; ")})`,
  );
});

test("verif #10110: non-identifier receiver chain degrades loudly", () => {
  const r = execFn("sortNonIdentifierChain");
  assert.ok(
    r.degradations.some((d) => d.includes("sort receiver not a bound identifier chain")),
    `expected loud non-identifier-chain degradation (got: ${r.degradations.join("; ")})`,
  );
});
