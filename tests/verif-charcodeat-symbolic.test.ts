/**
 * #10270 — charCodeAt must not push an unproven in-range assumption when the
 * receiver length or the index is symbolic/unprovable. The exact constant
 * path stays (in-range folds to the code unit, out-of-range degrades "JS NaN"),
 * everything symbolic degrades loudly and returns kind "any".
 *
 * Solver-free: translateFunction probes on fixtures/verif-charcodeat-symbolic.ts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-charcodeat-symbolic.ts");

type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };
type ParamFactory = (ctx: ReturnType<typeof newCtx>) => Record<string, SymVal>;

function probeRaw(fn: string, makeParams: ParamFactory = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, degradations };
}

function collectOps(t: Node, out: string[] = []): string[] {
  out.push(t.op);
  for (const k of t.kids) collectOps(k, out);
  return out;
}

const symbolicIndex: ParamFactory = (ctx) => ({ i: { kind: "num", t: ctx.Real.const("i") } });
const symbolicReceiver: ParamFactory = (ctx) => ({ s: { kind: "str", t: ctx.String.const("s") } });
const bothSymbolic: ParamFactory = (ctx) => ({
  s: { kind: "str", t: ctx.String.const("s") },
  i: { kind: "num", t: ctx.Real.const("i") },
});

test("verif #10270: exact constant charCodeAt path is unchanged", () => {
  const inRange = probeRaw("constReceiverConstInRange");
  assert.deepEqual(inRange.degradations, []);
  assert.equal(inRange.r.assumptions.length, 0);
  assert.equal(inRange.r.ret!.kind, "num");
  const t = (inRange.r.ret as { kind: "num"; t: Node }).t;
  assert.equal(t.c, 98, "constant in-range index folds to the code unit");
  assert.ok(!collectOps(t).includes("str.at") && !collectOps(t).includes("str.to_code"), "folds as a literal");

  for (const [fn, expected] of [
    ["constReceiverConstOutOfRange", "charCodeAt out-of-range (JS NaN)"],
    ["constReceiverConstNegative", "charCodeAt out-of-range (JS NaN)"],
  ] as const) {
    const { r, degradations } = probeRaw(fn);
    assert.equal(r.ret!.kind, "any", `${fn} must not produce a numeric term for NaN`);
    assert.equal(r.assumptions.length, 0, `${fn} must not assume anything`);
    assert.ok(
      degradations.some((d) => d.includes(expected)),
      `expected ${expected} for ${fn} (got: ${degradations.join("; ") || "none"})`,
    );
  }
});

test("verif #10270: symbolic index or receiver degrades loudly with no assumptions", () => {
  const cases: Array<[string, string, ParamFactory]> = [
    ["constReceiverSymbolicIndex", "charCodeAt with symbolic index", symbolicIndex],
    ["symbolicReceiverConstIndex", "charCodeAt with symbolic receiver", symbolicReceiver],
    ["symbolicReceiverSymbolicIndex", "charCodeAt with symbolic index", bothSymbolic],
  ];
  for (const [fn, expected, params] of cases) {
    const { r, degradations } = probeRaw(fn, params);
    assert.equal(r.assumptions.length, 0, `${fn} must not push an in-range assumption`);
    assert.equal(r.ret!.kind, "any", `${fn} must degrade to kind any`);
    assert.ok(
      degradations.some((d) => d.includes(expected)),
      `expected ${expected} for ${fn} (got: ${degradations.join("; ") || "none"})`,
    );
  }
});

test("verif #10270: symbolic charCodeAt equality is not folded to a constant", () => {
  for (const [fn, params] of [
    ["constReceiverSymbolicIndexEquals", symbolicIndex],
    ["symbolicReceiverConstIndexEquals", symbolicReceiver],
  ] as Array<[string, ParamFactory]>) {
    const { r, degradations } = probeRaw(fn, params);
    assert.equal(r.assumptions.length, 0, `${fn} must not push an in-range assumption`);
    assert.equal(r.ret!.kind, "any", `${fn} degrades instead of folding a boolean`);
    assert.ok(
      degradations.some((d) => d.includes("charCodeAt")),
      `expected a charCodeAt degradation for ${fn} (got: ${degradations.join("; ") || "none"})`,
    );
  }
});
