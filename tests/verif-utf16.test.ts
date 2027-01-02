/**
 * #10112 — UTF-16 string semantics in the symbolic executor (solver-free).
 *
 * SMT strings are sequences of code points while JS strings are UTF-16 code
 * units. Constant folds must match JS exactly; symbolic string operations must
 * never silently assume code-point semantics — they declare the BMP
 * no-surrogate domain assumption (str.in_re over ctx.pendingAsums, recorded in
 * ExecOut.proofLimitations) and non-BMP constant operands degrade loudly.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction, type ExecOut } from "../verif/symbolic.js";
import { newCtx, smt2Of } from "../verif/terms.js";

const fixture = resolve(import.meta.dirname, "fixtures/verif-utf16.ts");

type ParamSpec = "symStr" | "symNum";

function translate(fn: string, specs: Record<string, ParamSpec>): { out: ExecOut; smt2: string } {
  const ctx = newCtx();
  const params: Record<string, import("../verif/symbolic.js").SymVal> = {};
  for (const [name, spec] of Object.entries(specs)) {
    params[name] = spec === "symStr"
      ? { kind: "str", t: ctx.String.const(name) }
      : { kind: "num", t: ctx.Real.const(name) };
  }
  const { exec } = translateFunction({ file: fixture, function: fn, params, ctx });
  const out = exec();
  return { out, smt2: smt2Of(ctx, []).smt2 };
}

function constOf(v: ExecOut["ret"]): number | string | boolean | undefined {
  return v && "t" in v ? (v.t as { c?: number | string | boolean }).c : undefined;
}

function assertBmpDomainAssumed(smt2: string, label: string): void {
  assert.ok(smt2.includes("(str.in_re"), `${label}: BMP domain assumption must be asserted`);
  assert.ok(smt2.includes('(re.range "\\u{0000}" "\\u{d7ff}")'), `${label}: BMP lower range missing`);
  assert.ok(smt2.includes('(re.range "\\u{e000}" "\\u{ffff}")'), `${label}: BMP upper range missing`);
}

test("constant folds keep exact JS UTF-16 results", () => {
  const length = translate("constAstralLength", {});
  assert.equal(length.out.ret?.kind, "num");
  assert.equal(constOf(length.out.ret), "😀".length);
  assert.equal(constOf(length.out.ret), 2);
  assert.deepEqual(length.out.degradations, []);
  assert.deepEqual(length.out.proofLimitations, []);

  const slice = translate("constAstralSlice", {});
  assert.equal(constOf(slice.out.ret), "😀x".slice(0, 2));
  assert.deepEqual(slice.out.degradations, []);

  const units = translate("constAstralSliceUnits", {});
  assert.equal(constOf(units.out.ret), "😀x".slice(1, 2));
  assert.equal(constOf(units.out.ret), "\ude00");

  const at = translate("constAstralAt", {});
  assert.equal(constOf(at.out.ret), "😀x".at(1));
  assert.equal(constOf(at.out.ret), "\ude00");

  const cc = translate("constAstralCharCodeAt", {});
  assert.equal(constOf(cc.out.ret), "😀x".charCodeAt(0));
  assert.equal(constOf(cc.out.ret), 55357);

  const clampConst = translate("clampPrefixConst", {});
  assert.equal(constOf(clampConst.out.ret), "");
  assert.deepEqual(clampConst.out.degradations, []);
  assert.deepEqual(clampConst.out.proofLimitations, []);
});

test("symbolic string ops declare the BMP no-surrogate proof limitation", () => {
  const length = translate("symbolicLength", { s: "symStr" });
  assert.equal(length.out.ret?.kind, "num");
  assert.deepEqual(length.out.degradations, []);
  assert.equal(length.out.proofLimitations.length, 1);
  assert.match(length.out.proofLimitations[0]!, /UTF-16 string semantics: string \.length modeled over the BMP no-surrogate domain/);
  assertBmpDomainAssumed(length.smt2, "symbolicLength");

  for (const [fn, specs] of [
    ["symbolicSlice", { s: "symStr", i: "symNum" }],
    ["symbolicSubstring", { s: "symStr", i: "symNum" }],
    ["symbolicCharCodeAt", { s: "symStr", i: "symNum" }],
    ["symbolicAt", { s: "symStr", i: "symNum" }],
    ["symbolicConcat", { s: "symStr" }],
  ] as const) {
    const r = translate(fn, specs as Record<string, ParamSpec>);
    assert.deepEqual(r.out.degradations, [], `${fn}: no degradations`);
    assert.ok(r.out.proofLimitations.length >= 1, `${fn}: must record a proof limitation`);
    assert.ok(r.out.proofLimitations.every((l) => l.includes("UTF-16")), `${fn}: limitation names UTF-16`);
    assertBmpDomainAssumed(r.smt2, fn);
  }

  const includes = translate("symbolicIncludes", { s: "symStr", t: "symStr" });
  assert.deepEqual(includes.out.degradations, []);
  assert.ok(includes.out.proofLimitations.length >= 1);
  assertBmpDomainAssumed(includes.smt2, "symbolicIncludes");

  const concatLen = translate("symbolicConcatLength", { s: "symStr" });
  assert.equal(concatLen.out.ret?.kind, "num");
  assert.deepEqual(concatLen.out.degradations, []);
  assert.equal(concatLen.out.proofLimitations.length, 2);
  assertBmpDomainAssumed(concatLen.smt2, "symbolicConcatLength");
});

test("non-BMP constant operands degrade loudly instead of silent code-point semantics", () => {
  for (const [fn, op] of [
    ["astralConstantSymbolicSlice", "slice"],
    ["astralConstantSymbolicSubstring", "substring"],
    ["concatAstral", "string concatenation"],
  ] as const) {
    const specs: Record<string, ParamSpec> = fn === "concatAstral" ? { s: "symStr" } : { i: "symNum" };
    const r = translate(fn, specs);
    assert.equal(r.out.ret?.kind, "any", `${fn}: degraded to any`);
    assert.ok(
      r.out.degradations.some((d) => d.includes(op) && d.includes("non-BMP string constant operand") && d.includes("UTF-16 code units not modeled")),
      `${fn}: loud degradation expected, got ${JSON.stringify(r.out.degradations)}`,
    );
  }
});

test("astral constant receiver with symbolic index models code units or degrades loudly", () => {
  const r = translate("astralConstantSymbolicAt", { i: "symNum" });
  if (r.out.degradations.length > 0) {
    assert.equal(r.out.ret?.kind, "any");
    assert.ok(r.out.degradations.some((d) => d.includes("string .at") && d.includes("UTF-16 code units not modeled")));
  } else {
    assert.equal(r.out.ret?.kind, "str");
    assert.deepEqual(r.out.proofLimitations, []);
    const term = String((r.out.ret as { t: unknown }).t);
    assert.ok(/\\u\{(d83d|de00)\}/i.test(term), `code-unit model must mention surrogate units, got ${term}`);
  }
});

test("clampPrefix: symbolic text declares the limitation, constant astral input folds exact JS", () => {
  const sym = translate("clampPrefixWrapper", { text: "symStr", maxUnits: "symNum" });
  assert.equal(sym.out.ret?.kind, "str");
  assert.deepEqual(sym.out.degradations, []);
  assert.equal(sym.out.proofLimitations.length, 3);
  assert.ok(sym.out.proofLimitations.some((l) => l.includes("string .length")));
  assert.ok(sym.out.proofLimitations.some((l) => l.includes("string .charCodeAt")));
  assert.ok(sym.out.proofLimitations.some((l) => l.includes("string .slice")));
  assertBmpDomainAssumed(sym.smt2, "clampPrefixWrapper");

  const constant = translate("clampPrefixConst", {});
  assert.equal(constOf(constant.out.ret), "");
  assert.deepEqual(constant.out.degradations, []);
});
