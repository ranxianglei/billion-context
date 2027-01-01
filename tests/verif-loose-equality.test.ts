/**
 * #9897 — verif translator loose equality (`==` / `!=`) with null/undefined.
 *
 * JS abstract equality treats null and undefined as one nullish class:
 * `null == undefined` is true and `x == null` is true for both. The
 * translator folded nullish comparisons with strict kind equality, so
 * `x == null` with x=undefined produced model false (real true) and the
 * guarded kernel isPlainStringOrTextParts(content=undefined) folded wrong.
 *
 * Solver-free probes only (translateFunction + Term inspection).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction, type SymVal } from "../verif/symbolic.js";
import { newCtx, type Context, type Term } from "../verif/terms.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/verif-loose-equality.ts");
const OPENAI = resolve(import.meta.dirname, "../kernel/src/wire/openai.ts");

type Probe = {
  ret: SymVal | null;
  kind: string | undefined;
  constBool: boolean | undefined;
  term: string;
  degradations: string[];
};

function probe(file: string, fn: string, params: Record<string, SymVal>, ctx: Context = newCtx()): Probe {
  const { exec } = translateFunction({ file, function: fn, params, ctx });
  const r = exec();
  const ret = r.ret;
  const t = ret ? (ret as { t?: Term }).t : undefined;
  const c = t ? (t as { c?: unknown }).c : undefined;
  return {
    ret,
    kind: ret?.kind,
    constBool: typeof c === "boolean" ? c : undefined,
    term: t ? t.toString() : "",
    degradations: r.degradations,
  };
}

function assertConst(p: Probe, expected: boolean, label: string): void {
  assert.equal(p.kind, "bool", `${label}: boolean result`);
  assert.equal(p.constBool, expected, `${label}: constant ${expected}`);
  assert.deepEqual(p.degradations, [], `${label}: no degradations`);
}

test("#9897 loose == null / != null follow JS abstract equality for every value shape", () => {
  const ctx = newCtx();
  const shapes: [string, SymVal, boolean][] = [
    ["undefined", { kind: "undef" }, true],
    ["null", { kind: "null" }, true],
    ["string", { kind: "str", t: ctx.String.val("s") }, false],
    ["number", { kind: "num", t: ctx.Real.val(7) }, false],
    ["object", { kind: "obj", fields: new Map() }, false],
  ];
  for (const [name, value, nullish] of shapes) {
    assertConst(probe(FIXTURE, "eqNull", { x: value }, ctx), nullish, `x=${name}: x == null`);
    assertConst(probe(FIXTURE, "neNull", { x: value }, ctx), !nullish, `x=${name}: x != null`);
    assertConst(probe(FIXTURE, "eqUndef", { x: value }, ctx), nullish, `x=${name}: x == undefined`);
    assertConst(probe(FIXTURE, "neUndef", { x: value }, ctx), !nullish, `x=${name}: x != undefined`);
  }
});

test("#9897 null/undefined literals: loose equal, strict distinct", () => {
  assertConst(probe(FIXTURE, "nullLooseUndef", {}), true, "null == undefined");
  assertConst(probe(FIXTURE, "undefLooseNull", {}), true, "undefined == null");
  assertConst(probe(FIXTURE, "nullLooseNull", {}), true, "null == null");
  assertConst(probe(FIXTURE, "undefLooseUndef", {}), true, "undefined == undefined");
  assertConst(probe(FIXTURE, "nullNeUndef", {}), false, "null != undefined");
  assertConst(probe(FIXTURE, "nullStrictUndef", {}), false, "null === undefined");
});

test("#9897 strict === / !== stay strict against null and undefined", () => {
  assertConst(probe(FIXTURE, "strictEqNull", { x: { kind: "undef" } }), false, "undefined === null");
  assertConst(probe(FIXTURE, "strictEqNull", { x: { kind: "null" } }), true, "null === null");
  assertConst(probe(FIXTURE, "strictNeNull", { x: { kind: "undef" } }), true, "undefined !== null");
  assertConst(probe(FIXTURE, "strictNeNull", { x: { kind: "null" } }), false, "null !== null");
  assertConst(probe(FIXTURE, "strictEqUndef", { x: { kind: "undef" } }), true, "undefined === undefined");
  assertConst(probe(FIXTURE, "strictEqUndef", { x: { kind: "null" } }), false, "null === undefined");
  assertConst(probe(FIXTURE, "strictNeUndef", { x: { kind: "undef" } }), false, "undefined !== undefined");
  assertConst(probe(FIXTURE, "strictNeUndef", { x: { kind: "null" } }), true, "null !== undefined");
});

test("#9897 tagged maybe-nullish values consult undefUnder/nullUnder tags", () => {
  const ctx = newCtx();
  const s = ctx.String.const("s");
  const u = ctx.Bool.const("u");
  const n = ctx.Bool.const("n");

  const undefOnly: SymVal = { kind: "str", t: s, undefUnder: u };
  const p = probe(FIXTURE, "eqNull", { x: undefOnly }, ctx);
  assert.equal(p.kind, "bool");
  assert.equal(p.constBool, undefined, "tagged x == null is symbolic, not folded");
  assert.equal(p.term, "u");
  assert.deepEqual(p.degradations, []);
  const ne = probe(FIXTURE, "neNull", { x: undefOnly }, ctx);
  assert.equal(ne.term, "(not u)");
  assert.deepEqual(ne.degradations, []);
  assertConst(probe(FIXTURE, "strictEqNull", { x: undefOnly }, ctx), false, "tagged-undef x === null");
  assert.equal(probe(FIXTURE, "strictEqUndef", { x: undefOnly }, ctx).term, "u");

  const nullOnly = { kind: "str", t: s, nullUnder: n } as unknown as SymVal;
  const pn = probe(FIXTURE, "eqNull", { x: nullOnly }, ctx);
  assert.equal(pn.term, "n");
  assert.deepEqual(pn.degradations, []);
  assertConst(probe(FIXTURE, "strictEqUndef", { x: nullOnly }, ctx), false, "tagged-null x === undefined");
  assert.equal(probe(FIXTURE, "strictEqNull", { x: nullOnly }, ctx).term, "n");

  const both = { kind: "str", t: s, undefUnder: u, nullUnder: n } as unknown as SymVal;
  const pb = probe(FIXTURE, "eqNull", { x: both }, ctx);
  assert.equal(pb.term, "(or u n)", "loose == uses the union of both tags");
  assert.deepEqual(pb.degradations, []);
  assert.equal(probe(FIXTURE, "strictEqNull", { x: both }, ctx).term, "n");
  assert.equal(probe(FIXTURE, "strictEqUndef", { x: both }, ctx).term, "u");

  const objNull: SymVal = { kind: "obj", fields: new Map(), nullUnder: n };
  const po = probe(FIXTURE, "eqNull", { x: objNull }, ctx);
  assert.equal(po.term, "n");
  assert.deepEqual(po.degradations, []);
  assert.equal(probe(FIXTURE, "strictEqNull", { x: objNull }, ctx).term, "n");
});

test("#9897 comparisons the translator cannot model degrade loudly", () => {
  const unknownEq = probe(FIXTURE, "eqNull", { x: { kind: "any" } });
  assert.equal(unknownEq.kind, "any", "unknown-operand comparison is not folded");
  assert.ok(unknownEq.degradations.length > 0, "unknown-operand comparison records a degradation");

  const ctx = newCtx();
  const objNull: SymVal = { kind: "obj", fields: new Map(), nullUnder: ctx.Bool.const("n") };
  const ambiguous = probe(FIXTURE, "strictEqUndef", { x: objNull }, ctx);
  assert.equal(ambiguous.kind, "any", "obj/undefined strict compare is not folded");
  assert.ok(ambiguous.degradations.length > 0, "ambiguous obj nullish strict compare degrades");
});

test("#9897 guarded openai.ts isPlainStringOrTextParts(undefined) folds true with no degradations", () => {
  const ctx = newCtx();
  const undef = probe(OPENAI, "isPlainStringOrTextParts", { content: { kind: "undef" } }, ctx);
  assertConst(undef, true, "isPlainStringOrTextParts(undefined)");
  const nul = probe(OPENAI, "isPlainStringOrTextParts", { content: { kind: "null" } }, ctx);
  assertConst(nul, true, "isPlainStringOrTextParts(null)");
  const str = probe(OPENAI, "isPlainStringOrTextParts", { content: { kind: "str", t: ctx.String.const("c") } }, ctx);
  assertConst(str, true, "isPlainStringOrTextParts(string)");
});
