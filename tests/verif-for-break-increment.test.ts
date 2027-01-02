/**
 * #10194 — verif for-loop update ran on paths where the body had already
 * executed `break`: `let i=0; for(;i<2;i++){if(flag)break;} return i`
 * returned 1 instead of 0 when flag was true. The update must be guarded by
 * the non-break/non-return/non-throw path; `continue` still runs it.
 *
 * Solver-free: translateFunction probes evaluated against the real JS fixture.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import * as fixture from "./fixtures/verif-for-break-increment.js";

const file = resolve(import.meta.dirname, "fixtures/verif-for-break-increment.ts");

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
    case "<": return (args[0] as number) < (args[1] as number);
    case "<=": return (args[0] as number) <= (args[1] as number);
    case ">": return (args[0] as number) > (args[1] as number);
    case ">=": return (args[0] as number) >= (args[1] as number);
    case "+": return (args[0] as number) + (args[1] as number);
    case "-": return (args[0] as number) - (args[1] as number);
    case "*": return (args[0] as number) * (args[1] as number);
    case "to_real": return args[0];
    case "to_int": return Math.floor(args[0] as number);
    default: throw new Error(`unsupported op ${fn}`);
  }
}

function evalNum(v: SymVal, env: Record<string, number | boolean | string> = {}): number {
  assert.equal(v.kind, "num", "expected a numeric result");
  return evalTerm(v.t as unknown as Node, env) as number;
}

const CASES = [
  "breakFirst",
  "noBreak",
  "continueStillIncrements",
  "breakSecond",
  "breakImmediate",
  "breakBeforeWrite",
  "continueFirst",
] as const;

type CaseName = (typeof CASES)[number];
const fixtureFn = fixture as unknown as Record<CaseName, (flag: boolean) => number>;
const needsFlag = (fn: CaseName): boolean => fixtureFn[fn].length > 0;

test("verif #10194: every fixture export is exercised as a JS oracle", () => {
  assert.deepEqual(Object.keys(fixture).sort(), [...CASES].sort(), "fixture exports match CASES");
});

test("verif #10194: for-loop update is skipped on break paths (symbolic condition)", () => {
  for (const fn of CASES) {
    const ret = probeClean(fn, (ctx): Record<string, SymVal> => {
      if (!needsFlag(fn)) return {};
      return { flag: { kind: "bool", t: ctx.Bool.const("flag") } };
    });
    for (const flag of [true, false]) {
      assert.equal(evalNum(ret, { flag }), fixtureFn[fn](flag), `${fn}(flag=${flag}) matches JS`);
    }
  }
});

test("verif #10194: constant conditions fold to the JS answer", () => {
  for (const fn of CASES) {
    for (const flag of [true, false]) {
      const ret = probeClean(fn, (ctx): Record<string, SymVal> => {
        if (!needsFlag(fn)) return {};
        return { flag: { kind: "bool", t: ctx.Bool.val(flag) } };
      });
      assert.equal(evalNum(ret), fixtureFn[fn](flag), `${fn}(flag=${flag}) constant fold matches JS`);
    }
  }
});
