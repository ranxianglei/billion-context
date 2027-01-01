/**
 * #9917 — verif/terms.ts prefixOf/suffixOf constant fold was REVERSED.
 *
 * `prefixOf(s)` folded both-constant terms as `arg.startsWith(receiver)`
 * (real JS is `receiver.startsWith(arg)`); `suffixOf(s)` mirrored the same
 * reversal. The symbolic SMT emission (`str.prefixof`/`str.suffixof` with the
 * argument first) was already correct.
 *
 * Solver-free: direct Term probes + translateFunction probes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const fixture = resolve(import.meta.dirname, "fixtures/verif-prefix-suffix.ts");

type BoolTerm = { c?: number | string | boolean; toString(): string };

function call(fn: string, s: string, a: string) {
  const ctx = newCtx();
  return translateFunction({
    file: fixture,
    function: fn,
    params: {
      s: { kind: "str", t: ctx.String.val(s) },
      a: { kind: "str", t: ctx.String.val(a) },
    },
    ctx,
  }).exec();
}

const STARTS_CASES: [string, string][] = [
  ["abc", "ab"], // true
  ["ab", "abc"], // false (the pre-fix fold flipped this to true)
  ["abc", "bc"], // false
  ["abc", "abc"], // true
  ["abc", ""], // true
  ["", ""], // true
  ["", "a"], // false
];

const ENDS_CASES: [string, string][] = [
  ["abc", "bc"], // true
  ["abc", "ab"], // false (the pre-fix fold flipped this to true)
  ["abc", "abc"], // true
  ["abc", ""], // true
  ["", ""], // true
  ["", "a"], // false
];

test("verif #9917: translateFunction startsWith folds equal to real JS", () => {
  for (const [s, a] of STARTS_CASES) {
    const expected = s.startsWith(a);
    const r = call("startsWithConst", s, a);
    assert.deepEqual(r.degradations, [], `no degradations for startsWith(${JSON.stringify(s)}, ${JSON.stringify(a)})`);
    assert.equal(r.ret?.kind, "bool");
    const t = (r.ret as { kind: "bool"; t: BoolTerm }).t;
    assert.equal(t.c, expected, `'${s}'.startsWith('${a}') must fold to ${expected}`);
  }
});

test("verif #9917: translateFunction endsWith folds equal to real JS", () => {
  for (const [s, a] of ENDS_CASES) {
    const expected = s.endsWith(a);
    const r = call("endsWithConst", s, a);
    assert.deepEqual(r.degradations, [], `no degradations for endsWith(${JSON.stringify(s)}, ${JSON.stringify(a)})`);
    assert.equal(r.ret?.kind, "bool");
    const t = (r.ret as { kind: "bool"; t: BoolTerm }).t;
    assert.equal(t.c, expected, `'${s}'.endsWith('${a}') must fold to ${expected}`);
  }
});

test("verif #9917: Term.prefixOf/suffixOf constant fold is receiver-first", () => {
  const ctx = newCtx();
  for (const [s, a] of STARTS_CASES) {
    const t = ctx.String.val(s).prefixOf(ctx.String.val(a));
    assert.equal(t.c, s.startsWith(a), `prefixOf const fold for ('${s}','${a}')`);
  }
  for (const [s, a] of ENDS_CASES) {
    const t = ctx.String.val(s).suffixOf(ctx.String.val(a));
    assert.equal(t.c, s.endsWith(a), `suffixOf const fold for ('${s}','${a}')`);
  }
});

test("verif #9917: symbolic emission keeps arg-first SMT direction", () => {
  const ctx = newCtx();
  const s = ctx.String.const("s");
  const a = ctx.String.const("a");
  assert.equal(String(s.prefixOf(a)), "(str.prefixof a s)");
  assert.equal(String(s.suffixOf(a)), "(str.suffixof a s)");
});

test("verif #9917: symbolic arg is not folded and stays arg-first", () => {
  const ctx = newCtx();
  const r = translateFunction({
    file: fixture,
    function: "startsWithSymbolicArg",
    params: {
      s: { kind: "str", t: ctx.String.val("abc") },
      a: { kind: "str", t: ctx.String.const("a") },
    },
    ctx,
  }).exec();
  assert.equal(r.ret?.kind, "bool");
  const t = (r.ret as { kind: "bool"; t: BoolTerm }).t;
  assert.equal(t.c, undefined, "symbolic arg must not be folded to a constant");
  assert.equal(String(t), '(str.prefixof a "abc")', "receiver is the whole string, arg is the prefix");

  const ctx2 = newCtx();
  const r2 = translateFunction({
    file: fixture,
    function: "endsWithSymbolicArg",
    params: {
      s: { kind: "str", t: ctx2.String.val("abc") },
      a: { kind: "str", t: ctx2.String.const("a") },
    },
    ctx: ctx2,
  }).exec();
  const t2 = (r2.ret as { kind: "bool"; t: BoolTerm }).t;
  assert.equal(t2.c, undefined, "symbolic arg must not be folded to a constant");
  assert.equal(String(t2), '(str.suffixof a "abc")', "arg is the suffix, receiver is the whole string");
});

test("verif #9917: concrete receiver + symbolic arg is not folded wrongly", () => {
  const ctx = newCtx();
  const r = translateFunction({
    file: fixture,
    function: "endsWithSymbolicArg",
    params: {
      s: { kind: "str", t: ctx.String.val("abc") },
      a: { kind: "str", t: ctx.String.const("a") },
    },
    ctx,
  }).exec();
  const t = (r.ret as { kind: "bool"; t: BoolTerm }).t;
  assert.equal(t.c, undefined);
  assert.ok(!String(t).includes("false"), "must not collapse to a wrong constant");
});

test("verif #9917: anchored regex .test const receiver uses receiver-first prefixOf", () => {
  const ctx = newCtx();
  const hit = translateFunction({
    file: fixture,
    function: "anchoredRegexTest",
    params: { s: { kind: "str", t: ctx.String.val("acp_x") } },
    ctx,
  }).exec();
  assert.equal(hit.ret?.kind, "bool");
  const hitT = (hit.ret as { kind: "bool"; t: BoolTerm }).t;
  assert.notEqual(hitT.c, false, "real /^acp_/.test('acp_x') is true — pre-fix fold wrongly returned false");

  for (const s of ["xacp_", "acpx", ""]) {
    const c2 = newCtx();
    const miss = translateFunction({
      file: fixture,
      function: "anchoredRegexTest",
      params: { s: { kind: "str", t: c2.String.val(s) } },
      ctx: c2,
    }).exec();
    assert.equal(miss.ret?.kind, "bool");
    const missT = (miss.ret as { kind: "bool"; t: BoolTerm }).t;
    assert.equal(missT.c, /^acp_/.test(s), `anchored test fold for ${JSON.stringify(s)}`);
  }
});
