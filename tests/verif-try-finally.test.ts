/**
 * #10078 — verif translator try/finally semantics.
 *
 * An explicit `return` in `finally` overrides the try/catch return value;
 * a finally without an explicit abrupt completion preserves the try/catch
 * return value while its side effects still execute; a throw in finally
 * after a try return propagates. Unmodelable conditional abrupt completions
 * in finally degrade loudly instead of folding a wrong constant.
 *
 * Solver-free: translateFunction probes and constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-try-finally.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };

function probe(
  fn: string,
  params: (ctx: Ctx) => Record<string, SymVal> = () => ({}),
  portImpls?: Record<string, (...args: unknown[]) => SymVal>,
) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx, options: portImpls ? { portImpls: portImpls as never } : undefined }).exec();
  return { ctx, r };
}

function constNum(v: SymVal | null | undefined): number | undefined {
  return v && v.kind === "num" && typeof (v.t as Node).c === "number" ? ((v.t as Node).c as number) : undefined;
}

test("verif #10078: finally return overrides try return", () => {
  const { r } = probe("finallyReturnOverrides");
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(constNum(r.ret), 2, "try{return 1}finally{return 2} folds to 2");
});

test("verif #10078: finally side effects run while try return value is kept", () => {
  const observed: Array<number | string> = [];
  const { ctx, r } = probe(
    "finallyReturnKeepsValue",
    () => ({ observe: { kind: "any" } }),
    {
      observe: (arg) => {
        const n = constNum(arg as SymVal);
        observed.push(n ?? String((arg as { kind?: string })?.kind ?? "unknown"));
        return { kind: "undef" };
      },
    },
  );
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(constNum(r.ret), 7, "try{return 7}finally{s=10} keeps return value 7");
  assert.deepEqual(observed, [10], "finally ran and observed s === 10");
  assert.ok(ctx, "translation context created");
});

test("verif #10078: finally return overrides catch return", () => {
  const { r } = probe("catchReturnOverriddenByFinally");
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(constNum(r.ret), 9, "try{throw}catch{return 5}finally{return 9} folds to 9");
});

test("verif #10078: control try return with empty finally keeps value", () => {
  const { r } = probe("controlReturnWithEmptyFinally");
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(constNum(r.ret), 3, "try{return 3}finally{} folds to 3");
});

test("verif #10078: catch return is kept when finally does not return", () => {
  const { r } = probe("catchReturnKeptWithFinally");
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.equal(constNum(r.ret), 5, "try{throw}catch{return 5}finally{} folds to 5");
});

test("verif #10078: finally throw propagates after try return", () => {
  const observed: Array<number | string> = [];
  const { r } = probe(
    "finallyThrowsAfterTryReturn",
    () => ({ observe: { kind: "any" } }),
    {
      observe: (arg) => {
        const n = constNum(arg as SymVal);
        observed.push(n ?? String((arg as { kind?: string })?.kind ?? "unknown"));
        return { kind: "undef" };
      },
    },
  );
  assert.deepEqual(r.degradations, [], `no degradations expected (got: ${r.degradations.join("; ")})`);
  assert.ok(r.thrown && r.thrown.kind === "bool", "throw flag exposed");
  assert.equal(r.thrown.t.c, true, "finally throw propagates");
  assert.notEqual(constNum(r.ret), 4, "try return value is not kept when finally throws");
  assert.deepEqual(observed, [6], "finally side effect before throw ran");
});

test("verif #10078: conditional abrupt completion in finally degrades loudly", () => {
  const { r } = probe("conditionalFinallyReturn", (ctx) => ({ flag: { kind: "bool", t: ctx.Bool.const("flag") } }));
  assert.ok(
    r.degradations.some((d) => d.includes("try/finally conditional abrupt completion")),
    `expected a try/finally degradation (got: ${r.degradations.join("; ") || "none"})`,
  );
  assert.ok(r.ret && r.ret.kind === "any", "unmodeled finally shape degrades to any");
});
