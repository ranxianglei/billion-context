/**
 * #9919 — verif translator regex-literal compilation (verif/symbolic.ts regexToRe).
 *
 * Defects on 44b7c7360:
 *  (1) `^` / `$` anchors fell through the literal-run scanner and compiled as
 *      literal characters;
 *  (2) `\n` / `\t` / `\r` (and `\f` / `\v` / `\0`) escapes compiled to the
 *      literal letter ('n' / 't' / 'r');
 *  (3) quantifiers after a literal character were swallowed into the literal
 *      run (the pattern `a*` compiled as the literal two-char string "a*").
 *
 * Solver-free: translateFunction probes + term inspection. Supported patterns
 * must agree with real JS on concrete receivers (the compiled Re term is
 * rendered back to a JS RegExp and compared against the original literal);
 * unsupported shapes must record a degradation and must not fold.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-regex-parse.ts");

type T = { op: string; sort: string; kids: readonly T[]; c?: string | number | boolean };
type SymVal = { kind: string; t?: unknown; fields?: Map<string, unknown> };

function probe(fn: string): { ret: SymVal | null; degradations: string[] } {
  const ctx = newCtx();
  const s = ctx.String.const("s");
  const { exec } = translateFunction({ file, function: fn, params: { s: { kind: "str", t: s } }, ctx });
  const r = exec();
  return {
    ret: r.ret as SymVal | null,
    degradations: r.degradations.filter((d) => !d.startsWith("template")),
  };
}

const fnOf = (t: T): string => t.kids[0]!.op;
const escClass = (s: string): string =>
  s.replace(new RegExp("[\\\\\\]^-]", "g"), "\\$&").replace(/\n/g, "\\n").replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\f/g, "\\f").replace(/\v/g, "\\v").replace(/\0/g, "\\0");
const escLit = (s: string): string =>
  s.replace(new RegExp("[\\\\^$.*+?()[\\]{}|/\\-]", "g"), "\\$&").replace(/\n/g, "\\n").replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\f/g, "\\f").replace(/\v/g, "\\v").replace(/\0/g, "\\0");

/** Render a compiled SMT Re term back to an equivalent JS regex source. */
function reToJs(t: T): string {
  if (t.kids.length === 0) {
    if (t.op === "re.allchar") return "[\\s\\S]";
    throw new Error(`unsupported re atom: ${t.op}`);
  }
  const f = fnOf(t);
  if (t.op === "app1") {
    if (f === "str.to_re") return escLit(String(t.kids[1]!.c));
    if (f === "re.*") return `(?:${reToJs(t.kids[1]!)})*`;
    if (f === "re.+") return `(?:${reToJs(t.kids[1]!)})+`;
    if (f === "re.opt") return `(?:${reToJs(t.kids[1]!)})?`;
    throw new Error(`unsupported re app1: ${f}`);
  }
  if (t.op === "app2") {
    if (f === "re.++") return `(?:${reToJs(t.kids[1]!)})(?:${reToJs(t.kids[2]!)})`;
    if (f === "re.union") return `(?:${reToJs(t.kids[1]!)}|${reToJs(t.kids[2]!)})`;
    if (f === "re.range") return `[${escClass(String(t.kids[1]!.c))}-${escClass(String(t.kids[2]!.c))}]`;
    if (f === "re.diff") {
      const left = t.kids[1]!;
      const right = t.kids[2]!;
      if (left.op === "re.allchar" && right.kids.length > 0 && fnOf(right) === "str.to_re") {
        return `[^${escClass(String(right.kids[1]!.c))}]`;
      }
      throw new Error("unsupported re.diff shape");
    }
    throw new Error(`unsupported re app2: ${f}`);
  }
  throw new Error(`unsupported re term: ${t.op}`);
}

const RECEIVERS = [
  "", "a", "b", "ab", "baa", "aaa", "a\nb\n", "\n", "a\tb\t", "a\rb",
  "a\fb\vc", "abbbc", "ac", "abcabc", "aaaa", "xyz", "b\nn\n",
];

function assertMatchesJs(fn: string, literal: RegExp): string {
  const { ret, degradations } = probe(fn);
  assert.deepEqual(degradations, [], `${fn}: supported pattern must not degrade (got ${degradations.join("; ")})`);
  assert.ok(ret && ret.kind === "str", `${fn}: supported pattern folds to a string term`);
  const t = ret.t as T;
  assert.equal(t.op, "app3", `${fn}: result is a str.replace_re_all application`);
  assert.equal(fnOf(t), "str.replace_re_all", `${fn}: result is a str.replace_re_all application`);
  const src = reToJs(t.kids[2]!);
  const compiled = new RegExp(src, "g");
  for (const s of RECEIVERS) {
    assert.equal(
      s.replace(compiled, ""),
      s.replace(literal, ""),
      `${fn}: compiled /${src}/g must match ${literal} on ${JSON.stringify(s)}`,
    );
  }
  return src;
}

function assertDegrades(fn: string): string[] {
  const { ret, degradations } = probe(fn);
  assert.ok(degradations.length > 0, `${fn}: unsupported pattern must record a degradation`);
  assert.ok(ret && ret.kind === "any", `${fn}: unsupported pattern must not produce a silent fold (got kind ${ret?.kind})`);
  return degradations;
}

test("verif #9919: \\n escape compiles to a real newline, not the letter n", () => {
  assertMatchesJs("replaceNewline", /\n/g);
});

test("verif #9919: \\t / \\r / \\f / \\v escapes compile to real control chars", () => {
  assertMatchesJs("replaceTab", /\t/g);
  assertMatchesJs("replaceCr", /\r/g);
  assertMatchesJs("replaceFormFeed", /\f/g);
  assertMatchesJs("replaceVerticalTab", /\v/g);
});

test("verif #9919: control escapes inside a character class compile to real chars", () => {
  assertMatchesJs("replaceClassControlEscapes", /[\n\t]/g);
});

test("verif #9919: quantifier after a literal char applies to that char", () => {
  assertMatchesJs("replaceStar", /a*/g);
  assertMatchesJs("replaceRunQuantifier", /ab*c/g);
});

test("verif #9919: bounded quantifier after a literal char expands exactly", () => {
  assertMatchesJs("replaceBounded", /a{1,3}/g);
});

test("verif #9919: astral literal before a quantifier degrades loudly (no surrogate split)", () => {
  const d = assertDegrades("replaceAstralStar");
  assert.ok(d.some((x) => x.includes("replace")), `degradation names the replace call (got: ${d.join("; ")})`);
  assertMatchesJs("replaceBounded23", /a{2,3}/g);
});

test("verif #9919: lazy bounded quantifier {m,n}? degrades loudly (no re.opt fold)", () => {
  const d = assertDegrades("replaceLazyBounded");
  assert.ok(d.some((x) => x.includes("replace")), `degradation names the replace call (got: ${d.join("; ")})`);
  assertMatchesJs("replaceBounded23", /a{2,3}/g);
});

test("verif #9919: ^ anchor is rejected and degrades loudly (no literal ^ fold)", () => {
  const d = assertDegrades("replaceCaret");
  assert.ok(d.some((x) => x.includes("replace")), `degradation names the replace call (got: ${d.join("; ")})`);
});

test("verif #9919: $ anchor is rejected and degrades loudly (no literal $ fold)", () => {
  const d = assertDegrades("replaceDollar");
  assert.ok(d.some((x) => x.includes("replace")), `degradation names the replace call (got: ${d.join("; ")})`);
});

test("verif #9919: unknown escape (\\p{L}) is rejected and degrades loudly", () => {
  assertDegrades("replaceUnknownEscape");
});

test("verif #9919: regex .test with an unsupported pattern degrades loudly", () => {
  const d = assertDegrades("testCaret");
  assert.ok(d.some((x) => x.includes("regex") || x.includes(".test")), `degradation names the regex test (got: ${d.join("; ")})`);
});
