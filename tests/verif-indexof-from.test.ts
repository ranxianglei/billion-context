/**
 * #9899 — verif translator String.indexOf ignores `from`.
 *
 * The translator dropped the second argument, so `indexOf(search, from)`
 * always searched from 0. Real JS starts at max(0, trunc(from)), returns -1
 * for a non-empty search when from >= length, and returns min(max(0, from),
 * length) for an empty search.
 *
 * Solver-free: these are direct translateFunction probes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const fixture = resolve(import.meta.dirname, "fixtures/verif-indexof-from.ts");

type NumTerm = { c?: unknown; toString(): string };
type Probe = { kind: string; t?: NumTerm; degradations: string[] };

function runFixture(
  fn: string,
  params: (ctx: import("../verif/terms.js").Context) => Record<string, import("../verif/symbolic.js").SymVal>,
): Probe {
  const ctx = newCtx();
  const r = translateFunction({ file: fixture, function: fn, params: params(ctx), ctx }).exec();
  const ret = r.ret;
  assert.ok(ret, "translated fixture exposes a return value");
  return { kind: ret.kind, t: ret.kind === "num" ? (ret.t as unknown as NumTerm) : undefined, degradations: r.degradations };
}

function fromConst(haystack: string, needle: string, from: number): Probe {
  return runFixture("indexOfFrom", (ctx) => ({
    haystack: { kind: "str", t: ctx.String.val(haystack) },
    needle: { kind: "str", t: ctx.String.val(needle) },
    from: { kind: "num", t: ctx.Real.val(from) },
  }));
}

function singleArg(haystack: string, needle: string): Probe {
  return runFixture("indexOfSingle", (ctx) => ({
    haystack: { kind: "str", t: ctx.String.val(haystack) },
    needle: { kind: "str", t: ctx.String.val(needle) },
  }));
}

const CASES: { name: string; haystack: string; needle: string; from: number; expected: number }[] = [
  { name: "from=0", haystack: "abcabc", needle: "b", from: 0, expected: 1 },
  { name: "from=2", haystack: "abcabc", needle: "a", from: 2, expected: 3 },
  { name: "from beyond length (non-empty search) -> -1", haystack: "abc", needle: "a", from: 10, expected: -1 },
  { name: "negative from clamps to 0", haystack: "abc", needle: "a", from: -5, expected: 0 },
  { name: "absent search -> -1", haystack: "abc", needle: "z", from: 1, expected: -1 },
  { name: "empty search at from=0", haystack: "abc", needle: "", from: 0, expected: 0 },
  { name: "empty search at from=2", haystack: "abc", needle: "", from: 2, expected: 2 },
  { name: "empty search from beyond length clamps to length", haystack: "abc", needle: "", from: 10, expected: 3 },
];

test("verif #9899: indexOf(search, from) matches real JS for concrete supported cases", () => {
  for (const c of CASES) {
    assert.equal(c.haystack.indexOf(c.needle, c.from), c.expected, `sanity: real JS agrees for ${c.name}`);
    const r = fromConst(c.haystack, c.needle, c.from);
    assert.deepEqual(r.degradations, [], `no degradations for ${c.name}`);
    assert.equal(r.kind, "num", `numeric result for ${c.name}`);
    assert.equal(r.t?.c, c.expected, `${c.name}: expected indexOf(${JSON.stringify(c.needle)}, ${c.from}) = ${c.expected}`);
  }
});

test("verif #9899: single-argument indexOf form is unchanged", () => {
  const r = singleArg("abcabc", "b");
  assert.deepEqual(r.degradations, [], "no degradations for single-arg indexOf");
  assert.equal(r.kind, "num");
  assert.equal(r.t?.c, 1);
});

test("verif #9899: symbolic from is modeled correctly or degraded, never silently folded", () => {
  const r = runFixture("indexOfFrom", (ctx) => ({
    haystack: { kind: "str", t: ctx.String.val("aaa") },
    needle: { kind: "str", t: ctx.String.val("a") },
    from: { kind: "num", t: ctx.Real.const("from") },
  }));
  if (r.degradations.length > 0) {
    assert.ok(r.degradations.some((d) => d.includes("indexOf")), `degradation must name indexOf (got: ${r.degradations.join("; ")})`);
    return;
  }
  assert.equal(r.kind, "num", "modeled symbolic-from result must be numeric");
  assert.equal(r.t?.c, undefined, "symbolic from must not be silently folded to a concrete constant");
});

test("verif #9899: unsupported dynamic shapes degrade loudly", () => {
  const nonNumericFrom = runFixture("indexOfFrom", (ctx) => ({
    haystack: { kind: "str", t: ctx.String.val("aaa") },
    needle: { kind: "str", t: ctx.String.val("a") },
    from: { kind: "any" },
  }));
  assert.equal(nonNumericFrom.kind, "any");
  assert.ok(nonNumericFrom.degradations.some((d) => d.includes("indexOf")), "non-numeric from must degrade");

  const nonStringSearch = runFixture("indexOfFrom", (ctx) => ({
    haystack: { kind: "str", t: ctx.String.val("aaa") },
    needle: { kind: "any" },
    from: { kind: "num", t: ctx.Real.val(0) },
  }));
  assert.equal(nonStringSearch.kind, "any");
  assert.ok(nonStringSearch.degradations.some((d) => d.includes("indexOf")), "non-string search must degrade");
});
