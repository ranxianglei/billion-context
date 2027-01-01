/**
 * #10023 — verif translator String.fromCharCode / String.fromCodePoint semantics.
 *
 * The translator hardcoded fromCharCode to "" with no degradation (silent
 * wrong constant), and fromCodePoint had no arm at all (allowlisted in the
 * subset guard but threw TranslationUnsupported "unbound identifier String").
 * Constant arguments must fold to the real JS result; symbolic arguments
 * must degrade loudly to `any`.
 *
 * Solver-free: only translateFunction probes + constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-fromcharcode.ts");

function probe(fn: string) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: {}, ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
  return r;
}

function constOf(fn: string): string {
  const r = probe(fn);
  assert.equal(r.thrown, null, `${fn} must not throw`);
  const t = (r.ret as { kind: "str"; t: { c?: number | string | boolean } }).t;
  assert.equal(typeof t.c, "string", `${fn} folds to a constant string`);
  return t.c as string;
}

test("verif #10023: fromCharCode constant args fold to real JS result", () => {
  assert.equal(constOf("fromCharCodeAB"), "AB");
  assert.equal(constOf("fromCharCodeEmpty"), "");
  assert.equal(constOf("fromCharCodeSurrogateUnits"), "😀");
  assert.equal(constOf("fromCharCodeToUint16"), "A\uFFFF");
});

test("verif #10023: fromCodePoint constant args fold to real JS result", () => {
  assert.equal(constOf("fromCodePointAB"), "AB");
  assert.equal(constOf("fromCodePointEmpty"), "");
  assert.equal(constOf("fromCodePointAstral"), "😀");
});

test("verif #10023: fromCodePoint invalid constant args throw RangeError", () => {
  for (const fn of ["fromCodePointInvalidHigh", "fromCodePointInvalidFractional"]) {
    const ctx = newCtx();
    const r = translateFunction({ file, function: fn, params: {}, ctx }).exec();
    assert.ok(r.thrown && r.thrown.kind === "bool", `${fn} exposes a throw flag`);
    assert.equal(r.thrown.t.c, true, `${fn} must throw`);
  }
});

test("verif #10023: symbolic fromCharCode arg degrades loudly to any", () => {
  const ctx = newCtx();
  const n = ctx.Real.const("n");
  const r = translateFunction({
    file,
    function: "fromCharCodeSymbolic",
    params: { n: { kind: "num", t: n } },
    ctx,
  }).exec();
  assert.ok(
    r.degradations.some((d) => d.includes("fromCharCode")),
    `expected a fromCharCode degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "any", "degraded call yields an opaque value");
});

test("verif #10023: symbolic fromCodePoint arg degrades loudly to any", () => {
  const ctx = newCtx();
  const n = ctx.Real.const("n");
  const r = translateFunction({
    file,
    function: "fromCodePointSymbolic",
    params: { n: { kind: "num", t: n } },
    ctx,
  }).exec();
  assert.ok(
    r.degradations.some((d) => d.includes("fromCodePoint")),
    `expected a fromCodePoint degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "any", "degraded call yields an opaque value");
});
