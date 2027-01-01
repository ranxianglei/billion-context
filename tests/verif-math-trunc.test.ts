/**
 * #10045 — verif translator Math.trunc semantics.
 *
 * The translator modeled trunc as `If(x >= 0, floor(x), floor(x) + 1)`;
 * for negative integral inputs (Math.trunc(-2)) that yields -1 while JS
 * gives -2. JS trunc(x) = x < 0 ? ceil(x) : floor(x).
 *
 * Solver-free: translateFunction probes, constant-term inspection, and a
 * small JS evaluator over the emitted term for the symbolic case.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-math-trunc.ts");

interface TNode {
  op: string;
  c?: number | string | boolean;
  kids: readonly TNode[];
}

function probe(fn: string, params: Record<string, unknown> = {}) {
  const ctx = newCtx();
  const { exec } = translateFunction({ file, function: fn, params: params as never, ctx });
  const r = exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a numeric term`);
  return (r.ret as { kind: "num"; t: TNode }).t;
}

const constNum = (t: TNode): number | undefined => (typeof t.c === "number" ? t.c : undefined);

function evalTerm(t: TNode, env: Record<string, number>): number | boolean {
  if (t.kids.length === 0) {
    if (typeof t.c === "number" || typeof t.c === "boolean") return t.c;
    if (t.op in env) return env[t.op]!;
    throw new Error(`unbound leaf ${t.op}`);
  }
  if (t.op === "ite") return evalTerm(t.kids[0]!, env) ? evalTerm(t.kids[1]!, env) : evalTerm(t.kids[2]!, env);
  const fn = t.kids[0]!.op;
  const args = t.kids.slice(1).map((k) => evalTerm(k, env)) as number[];
  switch (fn) {
    case "to_real": return args[0]!;
    case "to_int": return Math.floor(args[0]!);
    case ">=": return args[0]! >= args[1]!;
    case ">": return args[0]! > args[1]!;
    case "<=": return args[0]! <= args[1]!;
    case "<": return args[0]! < args[1]!;
    case "=": return args[0]! === args[1]!;
    case "+": return args[0]! + args[1]!;
    case "-": return args[0]! - args[1]!;
    default: throw new Error(`unsupported op ${fn}`);
  }
}

test("verif #10045: Math.trunc constant folding matches JS Math.trunc", () => {
  const cases: [string, number][] = [
    ["truncNegInt", -2],
    ["truncNegOne", -1],
    ["truncNegFrac", -2.7],
    ["truncPosFrac", 2.7],
    ["truncPosInt", 3],
    ["truncNegHalf", -0.5],
  ];
  for (const [fn, input] of cases) {
    const expected = Math.trunc(input);
    const got = constNum(probe(fn));
    assert.equal(got, expected === 0 ? 0 : expected, `${fn}: Math.trunc(${input})`);
  }
});

test("verif #10045: Math.trunc(-2) folds to -2 (was -1)", () => {
  assert.equal(constNum(probe("truncNegInt")), -2);
});

test("verif #10045: symbolic Math.trunc matches JS on negative integers and non-integers", () => {
  const ctx = newCtx();
  const x = ctx.Real.const("x");
  const t = probe("truncSymbolic", { x: { kind: "num", t: x } }) as TNode;
  for (const v of [-3, -2.7, -2.5, -2, -1.5, -1, -0.5, -0.0001, 0, 0.5, 2, 2.7, 3.9]) {
    const got = evalTerm(t, { x: v });
    assert.equal(got, Math.trunc(v) + 0, `Math.trunc(${v})`);
  }
});
