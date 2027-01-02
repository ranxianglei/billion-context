/**
 * #10186 — object element writes/reads with numeric keys were silently
 * dropped/degraded. JS ToPropertyKey makes obj[1] ≡ obj["1"]: numeric
 * constant keys must read/write the string field exactly and enumerate via
 * Object.keys/values. Symbolic numeric keys and non-string/non-number keys
 * (bool/null/undefined) must degrade loudly (never silent wrong constant or
 * silent field drop). String keys stay unaffected.
 *
 * Solver-free: only translateFunction probes + term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-object-numeric-key.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op?: string; c?: number | string | boolean; kids?: readonly Node[]; toString(): string };
type TermVal = SymVal & { t?: Node };

function probe(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  return { ctx, ret: r.ret as TermVal | null, degradations: r.degradations };
}

function assertNoDegradations(degradations: string[], label: string): void {
  assert.deepEqual(degradations, [], `${label}: no degradations (got: ${degradations.join("; ")})`);
}

test("verif #10186: numeric key write then numeric key read is exact", () => {
  const r = probe("writeReadNumericKey");
  assertNoDegradations(r.degradations, "numeric write/read");
  assert.equal(r.ret?.kind, "num");
  assert.equal(r.ret?.t?.c, 20, "o[2] reads the field written as o[2] = 20");
});

test("verif #10186: Object.keys / values see numeric-keyed fields", () => {
  const len = probe("numericKeyObjectKeysLen");
  assertNoDegradations(len.degradations, "numeric keys length");
  assert.equal(len.ret?.t?.c, 2, "two numeric-keyed fields enumerated");
  const first = probe("numericKeyObjectKeysFirst");
  assertNoDegradations(first.degradations, "numeric keys first key");
  assert.equal(first.ret?.kind, "str");
  assert.equal(first.ret?.t?.c, "1", "enumeration yields the stringified key");
  const val = probe("numericKeyObjectValuesSecond");
  assertNoDegradations(val.degradations, "numeric key values");
  assert.equal(val.ret?.t?.c, 20, "Object.values includes numeric-keyed field values");
});

test("verif #10186: numeric and string forms name the same property", () => {
  const numWritten = probe("numericWrittenStringRead");
  assertNoDegradations(numWritten.degradations, "numeric write string read");
  assert.equal(numWritten.ret?.t?.c, 10);
  const strWritten = probe("stringWrittenNumericRead");
  assertNoDegradations(strWritten.degradations, "string write numeric read");
  assert.equal(strWritten.ret?.t?.c, 10);
});

test("verif #10186: zero, negative and fractional constant keys normalize via String(n)", () => {
  const zero = probe("zeroKeyRead");
  assertNoDegradations(zero.degradations, "zero key");
  assert.equal(zero.ret?.t?.c, 3, "o[0] uses key \"0\"");
  const neg = probe("negativeKeyRead");
  assertNoDegradations(neg.degradations, "negative key");
  assert.equal(neg.ret?.t?.c, 5, "o[-1] uses key \"-1\"");
  const frac = probe("fractionalKeyRead");
  assertNoDegradations(frac.degradations, "fractional key");
  assert.equal(frac.ret?.t?.c, 7, "o[1.5] uses key \"1.5\"");
});

test("verif #10186: symbolic numeric key read degrades loudly", () => {
  const r = probe("symbolicNumericKeyRead", (ctx) => ({
    k: { kind: "num", t: ctx.Real.const("k") },
  }));
  assert.equal(r.ret?.kind, "any", "symbolic numeric key read must not yield a concrete field");
  assert.ok(
    r.degradations.some((d) => d.includes("element access on object with symbolic numeric key")),
    `expected loud symbolic-numeric-key read degradation, got: ${r.degradations.join("; ")}`,
  );
});

test("verif #10186: symbolic numeric key write degrades loudly", () => {
  const r = probe("symbolicNumericKeyWrite", (ctx) => ({
    k: { kind: "num", t: ctx.Real.const("k") },
  }));
  assert.ok(
    r.degradations.some((d) => d.includes("object key write with symbolic numeric key")),
    `expected loud symbolic-numeric-key write degradation, got: ${r.degradations.join("; ")}`,
  );
});

test("verif #10186: bool/null/undefined object keys degrade loudly", () => {
  const boolRead = probe("booleanKeyRead", (ctx) => ({
    o: { kind: "obj", fields: new Map([["true", { kind: "num", t: ctx.Real.val(1) }]]) },
  }));
  assert.equal(boolRead.ret?.kind, "any", "boolean key read must not resolve a field");
  assert.ok(
    boolRead.degradations.some((d) => d.includes("element access on object with bool key")),
    `expected loud bool-key degradation, got: ${boolRead.degradations.join("; ")}`,
  );

  const nullWrite = probe("nullKeyWrite");
  assert.ok(
    nullWrite.degradations.some((d) => d.includes("object key write with null key")),
    `expected loud null-key degradation, got: ${nullWrite.degradations.join("; ")}`,
  );

  const undefRead = probe("undefinedKeyRead", (ctx) => ({
    o: { kind: "obj", fields: new Map() },
  }));
  assert.equal(undefRead.ret?.kind, "any", "undefined key read must not resolve a field");
  assert.ok(
    undefRead.degradations.some((d) => d.includes("element access on object with undef key")),
    `expected loud undefined-key degradation, got: ${undefRead.degradations.join("; ")}`,
  );
});

test("verif #10186: string keys are unaffected", () => {
  const literal = probe("stringKeyWriteRead");
  assertNoDegradations(literal.degradations, "string key write/read");
  assert.equal(literal.ret?.t?.c, 3);

  const symWrite = probe("symbolicStringKeyWriteRead", (ctx) => ({
    k: { kind: "str", t: ctx.String.const("k") },
  }));
  assertNoDegradations(symWrite.degradations, "symbolic string key write/read");
  assert.equal(symWrite.ret?.t?.c, 5, "symbolic string key write stays modeled via symFields");

  const symRead = probe("symbolicStringKeyRead", (ctx) => ({
    o: { kind: "obj", fields: new Map() },
    k: { kind: "str", t: ctx.String.const("k") },
  }));
  assertNoDegradations(symRead.degradations, "symbolic string key read");
  assert.equal(symRead.ret?.kind, "num");
});
