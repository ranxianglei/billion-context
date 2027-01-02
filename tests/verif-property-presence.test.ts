/**
 * #10192 — verif translator dropped object field presence conditions:
 * `const o = c ? { a: "x" } : {}; return o.a === undefined` folded false
 * (real JS: true when c is false). Field presence guards must survive branch
 * merges / spread copies and be consulted by member/bracket reads, with
 * `=== undefined`, `typeof` and truthiness following the condition.
 *
 * Solver-free: translateFunction probes evaluated against the real JS fixture.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import * as fixture from "./fixtures/verif-property-presence.js";

const file = resolve(import.meta.dirname, "fixtures/verif-property-presence.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };

function probe(fn: string, params: (ctx: Ctx) => Record<string, SymVal>) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  return { ctx, r };
}

function probeClean(fn: string, params: (ctx: Ctx) => Record<string, SymVal>): SymVal {
  const { r } = probe(fn, params);
  assert.deepEqual(r.degradations, [], `${fn}: no degradations (got: ${r.degradations.join("; ")})`);
  assert.ok(r.ret, `${fn}: returns a value`);
  return r.ret!;
}

function evalTerm(t: Node, env: Record<string, number | boolean | string>): number | boolean | string {
  if (t.kids.length === 0) {
    if (t.c !== undefined) return t.c;
    if (t.op in env) return env[t.op]!;
    throw new Error(`unbound leaf ${t.op}`);
  }
  if (t.op === "ite") return evalTerm(t.kids[0]!, env) ? evalTerm(t.kids[1]!, env) : evalTerm(t.kids[2]!, env);
  const fn = t.kids[0]!.op;
  const args = t.kids.slice(1).map((k) => evalTerm(k, env));
  switch (fn) {
    case "and": return args.every((v) => v === true);
    case "or": return args.some((v) => v === true);
    case "not": return !args[0];
    case "=": return args[0] === args[1];
    case "distinct": return args[0] !== args[1];
    case "str.len": return String(args[0]).length;
    case "to_real": return args[0];
    case "to_int": return Math.floor(args[0] as number);
    default: throw new Error(`unsupported op ${fn}`);
  }
}

function evalBool(v: SymVal, env: Record<string, number | boolean | string>): boolean {
  assert.equal(v.kind, "bool", "expected a boolean result");
  return evalTerm(v.t as unknown as Node, env) as boolean;
}

const CASES = [
  "isAbsent",
  "isPresent",
  "typeofAbsent",
  "truthyField",
  "inOperator",
  "bracketAbsent",
  "spreadAbsent",
  "spreadPresent",
  "spreadTypeof",
  "spreadValue",
  "spreadOverwrite",
  "bothArmsPresent",
  "objectFieldAbsent",
  "objectFieldPresent",
  "objectFieldTypeof",
  "objectFieldTruthy",
  "nestedFieldGuard",
  "arrayFieldAbsent",
  "arrayFieldGuard",
] as const;

type CaseName = (typeof CASES)[number];

test("verif #10192: every fixture export is exercised as a JS oracle", () => {
  assert.deepEqual(Object.keys(fixture).sort(), [...CASES].sort(), "fixture exports match CASES");
});

test("verif #10192: conditional field presence follows the branch (symbolic condition)", () => {
  for (const fn of CASES) {
    const ret = probeClean(fn, (ctx) => ({ c: { kind: "bool", t: ctx.Bool.const("c") } }));
    for (const c of [true, false]) {
      const expected = (fixture as unknown as Record<CaseName, (c: boolean) => boolean>)[fn](c);
      assert.equal(evalBool(ret, { c }), expected, `${fn}(c=${c}) matches JS`);
    }
  }
});

test("verif #10192: constant branches fold to the JS answer", () => {
  for (const fn of CASES) {
    for (const c of [true, false]) {
      const ret = probeClean(fn, (ctx) => ({ c: { kind: "bool", t: ctx.Bool.val(c) } }));
      const expected = (fixture as unknown as Record<CaseName, (c: boolean) => boolean>)[fn](c);
      assert.equal(evalBool(ret, {}), expected, `${fn}(c=${c}) constant fold matches JS`);
    }
  }
});
