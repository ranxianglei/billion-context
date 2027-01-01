/**
 * #10048 — verif translator Array.prototype.join phantom tail slots.
 *
 * The translator concatenated every slot in `recv.elems` regardless of
 * `recv.len`, so an array with len=1 and slots a,b,c folded "abc" (real JS:
 * "a"). JS join only visits indices 0..len-1, puts the separator only
 * between participating elements, converts null/undefined elements to "",
 * and defaults the separator to ",".
 *
 * Solver-free: only translateFunction probes + constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-array-join.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };

function probe(fn: string, params: (ctx: Ctx) => Record<string, SymVal> = () => ({})): Node {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
  return (r.ret as { kind: "str"; t: Node }).t;
}

function arrConstLen(ctx: Ctx, elems: string[], len: number): SymVal {
  return {
    kind: "arr",
    elems: elems.map((s) => ({ kind: "str", t: ctx.String.val(s) })),
    len: ctx.Real.val(len),
  };
}

function evalJoinTerm(t: Node, nVal: number): string | number | boolean {
  if (t.kids.length === 0) {
    if (t.c !== undefined) return t.c;
    if (t.op === "n") return nVal;
    throw new Error(`unexpected leaf term: ${t.op}`);
  }
  if (t.op === "ite") {
    const c = evalJoinTerm(t.kids[0]!, nVal);
    assert.equal(typeof c, "boolean");
    return evalJoinTerm(c === true ? t.kids[1]! : t.kids[2]!, nVal);
  }
  if (t.op === "app2") {
    const fn = t.kids[0]!.op;
    const a = evalJoinTerm(t.kids[1]!, nVal);
    const b = evalJoinTerm(t.kids[2]!, nVal);
    if (fn === "str.++") return `${a}${b}`;
    if (fn === ">") return (a as number) > (b as number);
  }
  throw new Error(`unexpected application: ${t.op}/${t.kids[0]?.op}`);
}

test("verif #10048: join ignores phantom tail slots beyond the real length", () => {
  for (const len of [0, 1, 2, 3]) {
    const t = probe("joinPhantomTail", (ctx) => ({ a: arrConstLen(ctx, ["a", "b", "c"], len) }));
    const expected = ["a", "b", "c"].slice(0, len).join("");
    assert.equal(t.c, expected, `len=${len} folds to ${JSON.stringify(expected)}`);
  }
});

test("verif #10048: separator appears only between participating elements", () => {
  for (const len of [0, 1, 2, 3]) {
    const t = probe("joinSeparatorParam", (ctx) => ({ a: arrConstLen(ctx, ["a", "b", "c"], len) }));
    const expected = ["a", "b", "c"].slice(0, len).join("-");
    assert.equal(t.c, expected, `len=${len} folds to ${JSON.stringify(expected)}`);
  }
});

test("verif #10048: empty array join is the empty string", () => {
  const t = probe("joinEmpty");
  assert.equal(t.c, ([] as string[]).join(","));
  assert.equal(t.c, "");
});

test("verif #10048: literal join with separator matches JS", () => {
  const t = probe("joinSeparator");
  assert.equal(t.c, ["a", "b", "c"].join("-"));
  assert.equal(t.c, "a-b-c");
});

test("verif #10048: null and undefined elements contribute empty strings", () => {
  const real = (["a", null, undefined, "b"] as (string | null | undefined)[]).join(",");
  assert.equal(real, "a,,,b");
  assert.equal(probe("joinNullish").c, real);
});

test("verif #10048: join without a separator uses the JS default comma", () => {
  const real = ["x", "y"].join();
  assert.equal(real, "x,y");
  assert.equal(probe("joinDefaultSeparator").c, real);
});

test("verif #10048: control case — plain string join is unchanged", () => {
  const real = ["x", "y"].join("");
  assert.equal(real, "xy");
  assert.equal(probe("joinControl").c, real);
});

test("verif #10048: symbolic len guards each slot with If(k < len, ...)", () => {
  const ctx = newCtx();
  const n = ctx.Real.const("n");
  const a: SymVal = {
    kind: "arr",
    elems: ["a", "b", "c"].map((s) => ({ kind: "str" as const, t: ctx.String.val(s) })),
    len: n,
  };
  const r = translateFunction({ file, function: "joinSeparatorParam", params: { a }, ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "str");
  const t = (r.ret as { kind: "str"; t: Node }).t;
  assert.equal(t.c, undefined, "symbolic len must not fold to a constant");
  const expr = String(t);
  for (const k of [0, 1, 2]) {
    assert.ok(expr.includes(`(> n ${k}.0)`), `slot ${k} guarded by n > ${k} (got ${expr})`);
  }
  for (const len of [0, 1, 2, 3]) {
    const expected = ["a", "b", "c"].slice(0, len).join("-");
    assert.equal(evalJoinTerm(t, len), expected, `symbolic term evaluates to JS result at len=${len}`);
  }
});

test("verif #10048: non-string, non-nullish element degrades loudly", () => {
  const ctx = newCtx();
  const r = translateFunction({ file, function: "joinNumberElement", params: {}, ctx }).exec();
  assert.ok(
    r.degradations.some((d) => d.includes("join")),
    `expected a join degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "any", "degraded join yields an opaque value");
});
