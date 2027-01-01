/**
 * #10046 — verif translator parseInt/parseFloat string→number modelling.
 *
 * String.toInt() folded any constant string with Number(av), emitting
 * non-integral Int literals ("7.9" → Int 7.9, sort-invalid SMT), and the
 * Number.parseInt/parseFloat path returned it for both functions, so
 * parseInt("7.9") * 1.5 folded to 11.85 while JS gives 10.5.
 *
 * Solver-free: only translateFunction probes + constant-term inspection.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import type { Term } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-parseint.ts");

// Unbound global parseInt/parseFloat probes live in a separate temp module: the
// loadModule walker registers any const arrow named parseInt/parseFloat from
// nested scopes module-wide (#10065), so this fixture's module-scope shadow
// would otherwise mask the builtin path.
const builtinDir = mkdtempSync(join(tmpdir(), "verif-parseint-"));
const builtinFile = join(builtinDir, "builtin.ts");
writeFileSync(
  builtinFile,
  [
    "export function globalParseInt(): number { return parseInt(\"42\", 10); }",
    "export function globalParseFloat(): number { return parseFloat(\"2.5\"); }",
    "export function globalParseIntPlusSign(): number { return parseInt(\"+5\"); }",
    "export function globalParseIntMinusSign(): number { return parseInt(\"-5\"); }",
    "export function globalParseFloatNegativeSign(): number { return parseFloat(\"-1.5\"); }",
    "",
  ].join("\n"),
);
after(() => rmSync(builtinDir, { recursive: true, force: true }));

type NumTerm = Term & { c?: number | string | boolean };

function assertSortValid(root: Term, label: string): void {
  const seen = new Set<Term>();
  const walk = (t: Term): void => {
    if (seen.has(t)) return;
    seen.add(t);
    if (t.sort === "Int" && t.kids.length === 0) {
      const c = (t as NumTerm).c;
      if (typeof c === "number") {
        assert.ok(Number.isInteger(c), `${label}: Int literal ${String(t)} must be an integer`);
      }
      assert.match(String(t), /^-?\d+$/, `${label}: Int literal must print as an integer`);
    }
    for (const k of t.kids) walk(k);
  };
  walk(root);
}

function probe(fn: string, makeParams?: (ctx: ReturnType<typeof newCtx>) => Record<string, SymVal>, from = file) {
  const ctx = newCtx();
  const params = makeParams ? makeParams(ctx) : {};
  const { exec } = translateFunction({ file: from, function: fn, params, ctx });
  const r = exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  if (r.ret && r.ret.kind === "num") assertSortValid((r.ret as { kind: "num"; t: Term }).t, fn);
  return { r, degradations };
}

function probeConst(fn: string, from = file): NumTerm {
  const { r, degradations } = probe(fn, undefined, from);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a numeric term`);
  const t = (r.ret as { kind: "num"; t: NumTerm }).t;
  assertSortValid(t, fn);
  return t;
}

test("verif #10046: canonical parseInt constants fold to integral Int terms", () => {
  const cases: [string, number][] = [
    ["parseIntCanonical", 42],
    ["parseIntRadix10", 42],
    ["parseIntNegative", -17],
    ["parseIntPlus", 7],
  ];
  for (const [fn, expected] of cases) {
    const t = probeConst(fn);
    assert.equal(t.sort, "Int", `${fn} returns an Int-sorted term`);
    assert.equal(t.c, expected, `${fn} value`);
    assert.ok(Number.isInteger(t.c as number), `${fn} is integral`);
    assert.equal(String(t), String(expected), `${fn} prints an integral Int literal`);
  }
});

test("verif #10046: parseInt fold combines with arithmetic without bogus constants", () => {
  const t = probeConst("parseIntFolded");
  assert.equal(t.c, 7 * 1.5, "parseInt('7', 10) * 1.5 matches JS");
  assert.equal(String(t), "10.5");
});

test("verif #10046: canonical parseFloat constants fold to Real terms", () => {
  const cases: [string, number][] = [
    ["parseFloatCanonical", 7.9 * 1.5],
    ["parseFloatInteger", 42],
    ["parseFloatNegative", -2.5],
    ["parseFloatDot", 0.5],
  ];
  for (const [fn, expected] of cases) {
    const t = probeConst(fn);
    assert.equal(t.sort, "Real", `${fn} returns a Real-sorted term`);
    assert.equal(t.c, expected, `${fn} value`);
    assert.equal(String(t), Number.isInteger(expected) ? `${expected}.0` : String(expected), `${fn} literal`);
  }
});

test("verif #10046: parseInt edge cases degrade loudly instead of folding wrong", () => {
  for (const fn of [
    "parseIntFractionGarbage",
    "parseIntLeadingGarbage",
    "parseIntRadix16",
    "parseIntWhitespace",
    "parseIntHex",
    "parseIntSymbolicRadix",
  ]) {
    const { r, degradations } = probe(fn, fn === "parseIntSymbolicRadix" ? (ctx) => ({ r: { kind: "num", t: ctx.Real.const("r") } }) : undefined);
    assert.ok(
      degradations.some((d) => d.includes("parseInt")),
      `${fn} records a parseInt degradation (got: ${degradations.join("; ") || "none"})`,
    );
    assert.equal(r.ret?.kind, "any", `${fn} degrades to an opaque value`);
  }
});

test("verif #10046: parseFloat edge cases degrade loudly instead of folding wrong", () => {
  for (const fn of ["parseFloatScientific", "parseFloatWhitespace", "parseFloatTrailingGarbage", "parseFloatHex"]) {
    const { r, degradations } = probe(fn);
    assert.ok(
      degradations.some((d) => d.includes("parseFloat")),
      `${fn} records a parseFloat degradation (got: ${degradations.join("; ") || "none"})`,
    );
    assert.equal(r.ret?.kind, "any", `${fn} degrades to an opaque value`);
  }
});

test("verif #10046: symbolic string parseInt/parseFloat degrade loudly", () => {
  for (const fn of ["parseIntSymbolic", "parseFloatSymbolic"]) {
    const { r, degradations } = probe(fn, (ctx) => ({ s: { kind: "str", t: ctx.String.const("s") } }));
    assert.ok(
      degradations.some((d) => d.includes("symbolic string")),
      `${fn} records a symbolic-string degradation (got: ${degradations.join("; ") || "none"})`,
    );
    assert.equal(r.ret?.kind, "any", `${fn} degrades to an opaque value`);
  }
});

test("verif #10046: String.toInt no longer emits fractional Int literals", () => {
  const ctx = newCtx();
  const fractional = ctx.String.val("7.9").toInt();
  assert.equal(fractional.sort, "Int");
  assert.equal(typeof fractional.c, "undefined", "non-integer string is not folded to an Int constant");
  assert.ok(String(fractional).includes("str.to_int"), "falls back to an uninterpreted Int term");
  assertSortValid(fractional, "toInt(7.9)");

  const garbage = ctx.String.val("12px").toInt();
  assert.equal(typeof garbage.c, "undefined");
  assert.ok(String(garbage).includes("str.to_int"));
  assertSortValid(garbage, "toInt(12px)");

  const ok = ctx.String.val("42").toInt();
  assert.equal(ok.sort, "Int");
  assert.equal(ok.c, 42);
  assert.equal(String(ok), "42");
});

test("verif #10046 follow-up: signed parseInt/parseFloat constants fold exactly", () => {
  for (const [fn, expected] of [
    ["globalParseIntPlusSign", 5],
    ["globalParseIntMinusSign", -5],
    ["globalParseFloatNegativeSign", -1.5],
  ] as [string, number][]) {
    const t = probeConst(fn, builtinFile);
    assert.equal(t.c, expected, `${fn} value`);
  }
});

test("verif #10046 round 2: unbound global parseInt/parseFloat still hit the builtin", () => {
  assert.equal(probeConst("globalParseInt", builtinFile).c, 42, "unbound parseInt('42', 10) folds 42");
  assert.equal(probeConst("globalParseFloat", builtinFile).c, 2.5, "unbound parseFloat('2.5') folds 2.5");
});

test("verif #10046 round 2: module-scope parseInt/parseFloat shadows the builtin", () => {
  assert.equal(probeConst("moduleParseIntShadow").c, 99, "module-scope parseInt arrow wins (99, not 42)");
  assert.equal(probeConst("moduleParseFloatShadow").c, 77, "module-scope parseFloat arrow wins (77, not 1.5)");
});

test("verif #10046 round 2: function-local closure still beats the module-scope shadow", () => {
  assert.equal(probeConst("localParseIntBeatsModule").c, 123, "inner parseInt closure returns 123");
  assert.equal(probeConst("localParseFloatBeatsModule").c, 45, "inner parseFloat closure returns 45");
});

test("verif #10046 follow-up: local parseInt/parseFloat closures shadow the builtins", () => {
  assert.equal(probeConst("localParseIntWins").c, 99, "local parseInt closure returns 99");
  assert.equal(probeConst("localParseFloatWins").c, 77, "local parseFloat closure returns 77");
});

test("verif #10046 follow-up: String.toInt folds only unsigned canonical numerals", () => {
  const ctx = newCtx();
  for (const s of ["+5", "-5", "007", "7.9", ""]) {
    const t = ctx.String.val(s).toInt();
    assert.equal(t.sort, "Int", `toInt(${JSON.stringify(s)}) has Int sort`);
    assert.equal(typeof t.c, "undefined", `toInt(${JSON.stringify(s)}) is not folded to a literal`);
    assert.ok(String(t).includes("str.to_int"), `toInt(${JSON.stringify(s)}) stays an str.to_int app`);
    assertSortValid(t, `toInt(${JSON.stringify(s)})`);
  }
  for (const [s, expected] of [["42", 42], ["0", 0], ["123456789", 123456789]] as [string, number][]) {
    const t = ctx.String.val(s).toInt();
    assert.equal(t.sort, "Int");
    assert.equal(t.c, expected, `toInt(${JSON.stringify(s)}) folds to ${expected}`);
    assert.equal(String(t), String(expected));
  }
});
