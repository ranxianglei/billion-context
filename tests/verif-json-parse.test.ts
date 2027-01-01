/**
 * #10075 — JSON.parse of a constant string.
 *
 * The translator folded any constant argument through JSON.parse, but an invalid
 * JSON constant silently returned `{ kind: "null" }` (so `JSON.parse("{bad") ===
 * null` folded true while real JS throws SyntaxError). Invalid constants must
 * record a loud degradation and not fold to null; legal `"null"`, objects,
 * arrays and the symbolic template path keep their exact folding, and the
 * existing array bound still degrades loudly instead of folding a truncated
 * value.
 *
 * Solver-free: translateFunction probes, constant-term inspection and a small
 * term evaluator.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-json-parse.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };
type Options = { maxArrayLength?: number };

function probe(
  fn: string,
  params: (ctx: Ctx) => Record<string, SymVal> = () => ({}),
  options?: Options,
) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx, options }).exec();
  return { ctx, r };
}

function probeNum(fn: string): number {
  const { r } = probe(fn);
  assert.deepEqual(r.degradations, [], `no degradations expected for ${fn} (got: ${r.degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a numeric term`);
  const t = (r.ret as { kind: "num"; t: Node }).t;
  assert.equal(typeof t.c, "number", `${fn} folds to a numeric constant`);
  return t.c as number;
}

test("verif #10075: invalid constant JSON records a loud degradation instead of folding to null", () => {
  const { r } = probe("invalidConstant");
  assert.ok(
    r.degradations.some((d) => d.includes("JSON.parse invalid constant")),
    `expected a JSON.parse invalid constant degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  const ret = r.ret;
  assert.ok(ret, "function returns a value");
  assert.notEqual(ret.kind, "null", "invalid JSON constant must not fold to null");
  assert.equal(ret.kind, "any", "invalid JSON constant degrades to any");
});

test("verif #10075: JSON.parse(invalid) === null does not fold true", () => {
  const { r } = probe("invalidConstantNullCheck");
  assert.ok(
    r.degradations.some((d) => d.includes("JSON.parse invalid constant")),
    `expected a JSON.parse invalid constant degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  const ret = r.ret;
  assert.ok(ret, "function returns a value");
  assert.notEqual(ret.kind, "null", "comparison result must not fold to the null constant");
  if (ret.kind === "bool") {
    const t = (ret as { kind: "bool"; t: Node }).t;
    assert.notEqual(t.c, true, "JSON.parse(invalid) === null must not silently fold true");
  }
});

test("verif #10075: legal JSON.parse(\"null\") still folds to the null constant", () => {
  const { r } = probe("parsesNull");
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "null", "JSON.parse(\"null\") folds to null");
});

test("verif #10075: legal JSON.parse(\"true\") folds to the boolean constant", () => {
  const { r } = probe("parsesBool");
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "bool", "JSON.parse(\"true\") returns a bool term");
  assert.equal((r.ret as { kind: "bool"; t: Node }).t.c, true, "folds to true");
});

test("verif #10075: valid JSON object keeps exact field folding", () => {
  assert.equal(probeNum("parsesObjectField"), 3);
});

test("verif #10075: valid nested JSON object keeps exact folding", () => {
  assert.equal(probeNum("parsesNestedObject"), 2);
});

test("verif #10075: valid JSON array keeps exact element folding", () => {
  assert.equal(probeNum("parsesArrayElement"), 20);
});

test("verif #10075: nested array over the modeled bound degrades loudly instead of folding", () => {
  const { r } = probe("parsesNestedOverLimit");
  assert.ok(
    r.degradations.some((d) => d.includes("JSON.parse array length") && d.includes("maxArrayLength")),
    `expected a JSON.parse array-bound degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  const ret = r.ret;
  assert.ok(ret, "function returns a value");
  assert.equal(ret.kind, "any", "over-bound nested array degrades to any");
});

test("verif #10075: explicit maxArrayLength bounds an over-limit constant", () => {
  const { r } = probe("parsesOverLimitExplicit", () => ({}), { maxArrayLength: 4 });
  assert.ok(
    r.degradations.some((d) => d.includes("JSON.parse array length") && d.includes("maxArrayLength 4")),
    `expected a JSON.parse array-bound degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "any", "over-limit array degrades to any");
});

test("verif #10075: explicit maxArrayLength still folds arrays within the bound", () => {
  const { r } = probe("parsesWithinExplicitLimit", () => ({}), { maxArrayLength: 4 });
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", "in-bound array returns a numeric term");
  assert.equal((r.ret as { kind: "num"; t: Node }).t.c, 3, "array element folds exactly");
});

test("verif #10075: symbolic concat template path is unaffected", () => {
  const { r } = probe("symbolicTemplate", (ctx) => ({
    id: { kind: "str", t: ctx.String.const("id") },
    text: { kind: "str", t: ctx.String.const("text") },
  }));
  assert.ok(
    !r.degradations.some((d) => d.includes("JSON.parse")),
    `template path must not record a JSON.parse degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  assert.ok(r.ret && r.ret.kind === "str", "template parse returns the field's string");
  const t = (r.ret as { kind: "str"; t: Node }).t;
  assert.equal(typeof t.c, "undefined", "template hole stays symbolic (not folded to a constant)");
  assert.equal(t.op, "id", "returns the id hole term from the template");
});
