/**
 * #10051 — verif translator array element reads ignore the logical length.
 *
 * `elementAccess` bounds-checked constant indices against the physical slot
 * vector (`elems.length`) only, so a phantom tail slot (len < elems.length)
 * was returned instead of undefined. JS reads at index < 0 or >= len are
 * undefined, so `xs[2] === undefined` must fold true when len is 1.
 *
 * Solver-free: translateFunction probes, constant-term inspection, and a
 * small JS evaluator over the emitted term for symbolic cases.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-array-index.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };

function arrConst(ctx: Ctx, elems: number[], len: number): SymVal {
  return {
    kind: "arr",
    elems: elems.map((v) => ({ kind: "num" as const, t: ctx.Real.val(v) })),
    len: ctx.Real.val(len),
  };
}

function probe(fn: string, params: (ctx: Ctx) => Record<string, SymVal> = () => ({})): SymVal {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret, `${fn} returns a value`);
  return r.ret!;
}

function probeBool(fn: string, params: (ctx: Ctx) => Record<string, SymVal> = () => ({})): Node {
  const ret = probe(fn, params);
  assert.ok(ret.kind === "bool", `${fn} returns a boolean term`);
  return ret.t as unknown as Node;
}

function evalTerm(t: Node, env: Record<string, number>): number | boolean {
  if (t.kids.length === 0) {
    if (typeof t.c === "number" || typeof t.c === "boolean") return t.c;
    if (t.op === "true") return true;
    if (t.op === "false") return false;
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
    case ">=": return (args[0] as number) >= (args[1] as number);
    case ">": return (args[0] as number) > (args[1] as number);
    case "<=": return (args[0] as number) <= (args[1] as number);
    case "<": return (args[0] as number) < (args[1] as number);
    case "=": return args[0] === args[1];
    case "to_real": return args[0];
    case "to_int": return Math.floor(args[0] as number);
    default: throw new Error(`unsupported op ${fn}`);
  }
}

test("verif #10051: constant index past the logical length reads undefined", () => {
  const t = probeBool("constIndexPhantom", (ctx) => ({ a: arrConst(ctx, [10, 20, 30], 1) }));
  assert.equal(t.c, true, "a[2] past len=1 is undefined");
});

test("verif #10051: !== undefined beyond the logical length folds false", () => {
  const t = probeBool("constIndexPhantomNe", (ctx) => ({ a: arrConst(ctx, [10, 20, 30], 1) }));
  assert.equal(t.c, false, "a[2] past len=1 is not defined");
});

test("verif #10051: negative constant index reads undefined", () => {
  for (const len of [0, 1, 3]) {
    const t = probeBool("constIndexNegative", (ctx) => ({ a: arrConst(ctx, [10, 20, 30], len) }));
    assert.equal(t.c, true, `a[-1] is undefined at len=${len}`);
  }
});

test("verif #10051: in-bounds constant reads are unchanged", () => {
  const absent = probeBool("constIndexInLiveSlot", (ctx) => ({ a: arrConst(ctx, [10, 20, 30], 1) }));
  assert.equal(absent.c, false, "live slot 0 is not undefined");
  const ret = probe("constIndexInBounds", (ctx) => ({ a: arrConst(ctx, [10, 20, 30], 1) }));
  assert.ok(ret.kind === "num", "live slot read keeps its number kind");
  assert.equal((ret.t as unknown as Node).c, 10, "live slot 0 yields 10");
});

test("verif #10051: literal arrays match JS out-of-range semantics", () => {
  assert.equal(probeBool("literalBeyond").c, true, "[1][2] is undefined");
  assert.equal(probeBool("literalNegative").c, true, "[1][-1] is undefined");
  assert.equal(probeBool("literalEmpty").c, true, "[][0] is undefined");
});

test("verif #10051: symbolic index stops at the logical length", () => {
  const t = probeBool("symbolicIndexRead", (ctx) => ({
    a: arrConst(ctx, [10, 20, 30], 1),
    i: { kind: "num", t: ctx.Real.const("i") },
  }));
  // len=1: only slot 0 is live (value 10); every other index is undefined.
  for (const i of [-1, 0, 1, 2, 3]) {
    assert.equal(evalTerm(t, { i }), i !== 0, `a[${i}] === undefined at len=1`);
  }
});

test("verif #10051: symbolic logical length keeps the undefined tag", () => {
  const t = probeBool("symbolicLenRead", (ctx) => {
    const n = ctx.Real.const("n");
    return {
      a: {
        kind: "arr",
        elems: [10, 20].map((v) => ({ kind: "num" as const, t: ctx.Real.val(v) })),
        len: n,
      },
    };
  });
  for (const n of [0, 1, 2]) {
    assert.equal(evalTerm(t, { n }), n <= 0, `a[0] === undefined tracks n=${n}`);
  }
});
