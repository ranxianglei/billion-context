/**
 * #10127 — verif translator dropped the object/array element presence guard
 * in symbolic indexing and `.find`: `const a=[{v:1}]; a[i] === undefined`
 * folded false (real i=5 → true) and a no-match `.find` kept the object.
 *
 * Out-of-range reads and no-match searches must yield `undefined` (via the
 * conditional ite / undefUnder tag), never an unconditional object. Ambiguous
 * nullish strict comparisons still degrade loudly.
 *
 * Solver-free: translateFunction probes, term evaluation against real JS.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-array-object-elem.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };

function probe(fn: string, params: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  return { ctx, r };
}

function probeClean(fn: string, params: (ctx: Ctx) => Record<string, SymVal> = () => ({})): SymVal {
  const { r } = probe(fn, params);
  assert.deepEqual(r.degradations, [], `${fn}: no degradations (got: ${r.degradations.join("; ")})`);
  assert.ok(r.ret, `${fn}: returns a value`);
  return r.ret!;
}

const symN = (ctx: Ctx, name: string): SymVal => ({ kind: "num", t: ctx.Real.const(name) });
const symB = (ctx: Ctx, name: string): SymVal => ({ kind: "bool", t: ctx.Bool.const(name) });
const symS = (ctx: Ctx, name: string): SymVal => ({ kind: "str", t: ctx.String.const(name) });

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
    case ">=": return (args[0] as number) >= (args[1] as number);
    case ">": return (args[0] as number) > (args[1] as number);
    case "<=": return (args[0] as number) <= (args[1] as number);
    case "<": return (args[0] as number) < (args[1] as number);
    case "+": return (args[0] as number) + (args[1] as number);
    case "-": return (args[0] as number) - (args[1] as number);
    case "*": return (args[0] as number) * (args[1] as number);
    case "to_real": return args[0];
    case "to_int": return Math.floor(args[0] as number);
    default: throw new Error(`unsupported op ${fn}`);
  }
}

function evalBool(v: SymVal, env: Record<string, number | boolean | string> = {}): boolean {
  assert.equal(v.kind, "bool", "expected a boolean result");
  return evalTerm(v.t as unknown as Node, env) as boolean;
}

function evalNum(v: SymVal, env: Record<string, number | boolean | string> = {}): number {
  assert.equal(v.kind, "num", "expected a numeric result");
  return evalTerm(v.t as unknown as Node, env) as number;
}

test("verif #10127: constant indexing and find match real JS", () => {
  const a = [{ v: 1 }];
  for (const i of [-1, 0, 1, 5]) {
    const env = { i };
    assert.equal(evalBool(probeClean("indexUndef", (ctx) => ({ i: { kind: "num", t: ctx.Real.val(i) } }))), a[i] === undefined, `a[${i}] === undefined`);
    assert.equal(evalBool(probeClean("indexNeUndef", (ctx) => ({ i: { kind: "num", t: ctx.Real.val(i) } }))), a[i] !== undefined, `a[${i}] !== undefined`);
    assert.equal(evalBool(probeClean("indexTruthy", (ctx) => ({ i: { kind: "num", t: ctx.Real.val(i) } }))), !!a[i], `!!a[${i}]`);
    assert.equal(evalBool(probeClean("indexTypeof", (ctx) => ({ i: { kind: "num", t: ctx.Real.val(i) } }))), typeof a[i] === "object", `typeof a[${i}]`);
    assert.equal(evalBool(probeClean("indexFieldOptionalUndef", (ctx) => ({ i: { kind: "num", t: ctx.Real.val(i) } }))), a[i]?.v === undefined, `a[${i}]?.v === undefined`);
    assert.equal(evalNum(probeClean("indexFieldValue", (ctx) => ({ i: { kind: "num", t: ctx.Real.val(i) } }))), a[i] ? a[i]!.v : -1, `a[${i}] ? v : -1`);
  }
  assert.equal(evalBool(probeClean("findNoMatch")), false, "no-match find is falsy");
  assert.equal(evalBool(probeClean("findMatch")), true, "matching find is truthy");
  assert.equal(evalBool(probeClean("findElemUndef")), true, "x === undefined never matches");
  assert.equal(evalBool(probeClean("findElemTruthy")), false, "x === undefined find is undefined");
  assert.equal(evalNum(probeClean("filterLen")), 1, "filter keeps v=2");
  assert.equal(evalNum(probeClean("mapField")), 1, "map preserves element value");
});

test("verif #10127: symbolic index keeps the element presence guard", () => {
  const a = [{ v: 1 }];
  const idxParams = (ctx: Ctx) => ({ i: symN(ctx, "i") });
  const undef = probeClean("indexUndef", idxParams);
  const neUndef = probeClean("indexNeUndef", idxParams);
  const truthy = probeClean("indexTruthy", idxParams);
  const typeofObj = probeClean("indexTypeof", idxParams);
  const fieldOptUndef = probeClean("indexFieldOptionalUndef", idxParams);
  const fieldValue = probeClean("indexFieldValue", idxParams);
  for (const i of [-1, 0, 1, 5]) {
    const env = { i };
    assert.equal(evalBool(undef, env), a[i] === undefined, `symbolic a[${i}] === undefined`);
    assert.equal(evalBool(neUndef, env), a[i] !== undefined, `symbolic a[${i}] !== undefined`);
    assert.equal(evalBool(truthy, env), !!a[i], `symbolic !!a[${i}]`);
    assert.equal(evalBool(typeofObj, env), typeof a[i] === "object", `symbolic typeof a[${i}]`);
    assert.equal(evalBool(fieldOptUndef, env), a[i]?.v === undefined, `symbolic a[${i}]?.v === undefined`);
    assert.equal(evalNum(fieldValue, env), a[i] ? a[i]!.v : -1, `symbolic a[${i}] ? v : -1`);
  }
  assert.equal(evalBool(undef, { i: 0 }), false, "in-range index is not undefined");
  assert.equal(evalBool(undef, { i: 5 }), true, "out-of-range index is undefined");
});

test("verif #10127: symbolic find predicate keeps no-match undefined", () => {
  const a = [{ v: 1 }];
  const p = (ctx: Ctx) => ({ t: symN(ctx, "t") });
  const findUndef = probeClean("findSymUndef", p);
  const findTruthy = probeClean("findSymTruthy", p);
  const findValue = probeClean("findSymValue", p);
  const findIndex = probeClean("findIndexSym", p);
  for (const t of [-1, 0, 1, 2]) {
    const env = { t };
    const hit = a.find((x) => x.v === t);
    assert.equal(evalBool(findUndef, env), hit === undefined, `find(v===${t}) === undefined`);
    assert.equal(evalBool(findTruthy, env), !!hit, `!!find(v===${t})`);
    assert.equal(evalNum(findValue, env), hit ? hit.v : -1, `find(v===${t}) ? v : -1`);
    assert.equal(evalNum(findIndex, env), a.findIndex((x) => x.v === t), `findIndex(v===${t})`);
  }
  assert.equal(evalBool(findUndef, { t: 2 }), true, "no match yields undefined");
  assert.equal(evalBool(findTruthy, { t: 2 }), false, "no match is falsy");
});

test("verif #10127: find over a symbolic-length slice matches JS", () => {
  const a = [{ v: 1 }];
  const p = (ctx: Ctx) => ({ n: symN(ctx, "n"), t: symN(ctx, "t") });
  const findUndef = probeClean("findSliceUndef", p);
  for (const n of [-1, 0, 1, 2]) {
    for (const t of [0, 1, 2]) {
      const xs = a.slice(0, n);
      const hit = xs.find((x) => x.v === t);
      assert.equal(evalBool(findUndef, { n, t }), hit === undefined, `slice(0,${n}).find(v===${t}) === undefined`);
    }
  }
});

test("verif #10127: dynamic object key keeps the missing-field guard", () => {
  const o: Record<string, { v: number }> = { a: { v: 1 } };
  const p = (ctx: Ctx) => ({ k: symS(ctx, "k") });
  const keyUndef = probeClean("indexStrKeyUndef", p);
  const keyTruthy = probeClean("indexStrKeyTruthy", p);
  for (const k of ["a", "b", ""]) {
    assert.equal(evalBool(keyUndef, { k }), o[k] === undefined, `o[${JSON.stringify(k)}] === undefined`);
    assert.equal(evalBool(keyTruthy, { k }), !!o[k], `!!o[${JSON.stringify(k)}]`);
  }
});

test("verif #10127: undefined vs null arms stay distinct; ambiguous compare degrades loudly", () => {
  const p = (ctx: Ctx) => ({ c: symB(ctx, "c") });
  const undefRet = probeClean("objOrUndef", p);
  assert.equal(undefRet.kind, "obj", "maybe-undefined object keeps its object shape");
  assert.ok((undefRet as { undefUnder?: unknown }).undefUnder !== undefined, "undefined arm rides undefUnder");
  const nullRet = probeClean("objOrNull", p);
  assert.ok((nullRet as { nullUnder?: unknown }).nullUnder !== undefined, "null arm rides nullUnder");

  const undefStrict = probeClean("objOrUndefStrictUndef", p);
  for (const c of [true, false]) {
    assert.equal(evalBool(undefStrict, { c }), c, `objOrUndef(${c}) === undefined`);
  }
  const { r } = probe("objOrNullStrictUndef", p);
  assert.equal(r.ret?.kind, "any", "obj/null arm vs undefined strict compare is not folded");
  assert.ok(r.degradations.some((d) => d.includes("ambiguous obj/arr nullish strict equality")), "loud degradation recorded");
});

test("verif #10127: chained null/undefined merges keep strict compare undecidable and loud", () => {
  const p = (ctx: Ctx) => ({ a: symB(ctx, "a"), b: symB(ctx, "b") });
  const loose = probeClean("mergedNullishLooseNull", p);
  for (const a of [true, false]) {
    for (const b of [true, false]) {
      let o: { v: number } | null | undefined = { v: 1 };
      if (a) o = null;
      if (b) o = undefined;
      assert.equal(evalBool(loose, { a, b }), o == null, `merged == null a=${a} b=${b}`);
    }
  }
  for (const fn of ["mergedNullishEqNull", "mergedNullishEqUndef", "mkNullishEqNull"]) {
    const { r } = probe(fn, p);
    assert.equal(r.ret?.kind, "any", `${fn} is not silently folded`);
    assert.ok(r.degradations.some((d) => d.includes("ambiguous obj/arr nullish strict equality")), `${fn} degrades loudly`);
  }
  const looseMk = probeClean("mkNullishLooseNull", p);
  for (const a of [true, false]) {
    for (const b of [true, false]) {
      const mk = (): { v: number } | null | undefined => {
        if (a) return null;
        if (b) return undefined;
        return { v: 1 };
      };
      assert.equal(evalBool(looseMk, { a, b }), mk() == null, `mkNullish == null a=${a} b=${b}`);
    }
  }
});
