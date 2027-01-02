/**
 * #10241 — verif String() silently dropped conditional nullish absence tags.
 *
 * `let x: string | undefined = "a"; if (c) x = undefined; String(x)` folded the
 * constant "a" even though real JS returns "undefined" on the absent path. The
 * String() handler looked only at the payload sort and ignored undefUnder /
 * nullUnder. Tagged scalars must model the absent arm as an ite (or degrade
 * loudly when the payload is not foldable); unsafe tags degrade loudly; and
 * untagged constants keep exact JS ToString semantics (null, undefined,
 * booleans, numbers, no-arg "").
 *
 * Solver-free: translateFunction probes over emitted terms + real JS oracle
 * from the fixture.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import {
  branchStrUndefIf,
  branchStrNullIf,
  branchStrUndefTern,
  branchNumUndefIf,
  branchNumNullIf,
  branchBoolUndefIf,
  branchBoolNullIf,
  constNull,
  constUndefined,
  constTrue,
  constFalse,
  constPositiveInt,
  constNegativeDecimal,
  constString,
  noArg,
  paramString,
  paramBool,
  paramNum,
  taggedObjectNull,
  taggedArrayUndef,
} from "./fixtures/verif-string-nullish-tag.js";

const file = resolve(import.meta.dirname, "fixtures/verif-string-nullish-tag.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };
type ParamFactory = (ctx: Ctx) => Record<string, SymVal>;

function probe(fn: string, makeParams: ParamFactory = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  return { r, degradations: r.degradations };
}

function strTermOf(fn: string, makeParams?: ParamFactory): Node {
  const { r, degradations } = probe(fn, makeParams);
  assert.deepEqual(degradations, [], `${fn}: no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "str", `${fn}: returns a string term`);
  return (r.ret as { kind: "str"; t: Node }).t;
}

function constStringOf(fn: string, makeParams?: ParamFactory): string {
  const t = strTermOf(fn, makeParams);
  assert.equal(typeof t.c, "string", `${fn}: must fold to a string constant (got ${String(t)})`);
  return t.c as string;
}

type EvalEnv = Record<string, string | boolean>;

function evalTerm(t: Node, env: EvalEnv): string | boolean {
  if (t.c !== undefined) return t.c as string | boolean;
  if (t.kids.length === 0) {
    if (t.op in env) return env[t.op]!;
    throw new Error(`unbound term ${t.op}`);
  }
  if (t.op === "ite") {
    return evalTerm(t.kids[0]!, env) ? evalTerm(t.kids[1]!, env) : evalTerm(t.kids[2]!, env);
  }
  if (t.op === "app1") {
    const f = (t.kids[0]!.c ?? t.kids[0]!.op) as string;
    const a = evalTerm(t.kids[1]!, env);
    if (f === "not") return !a;
    throw new Error(`app1 ${f}`);
  }
  if (t.op === "app2") {
    const f = (t.kids[0]!.c ?? t.kids[0]!.op) as string;
    const a = evalTerm(t.kids[1]!, env);
    const b = evalTerm(t.kids[2]!, env);
    if (f === "and") return Boolean(a) && Boolean(b);
    if (f === "or") return Boolean(a) || Boolean(b);
    if (f === "=") return a === b;
    if (f === "distinct") return a !== b;
    if (f === "str.++") return String(a) + String(b);
    throw new Error(`app2 ${f}`);
  }
  throw new Error(`op ${t.op}`);
}

function evalStr(t: Node, env: EvalEnv = {}): string {
  const v = evalTerm(t, env);
  assert.equal(typeof v, "string", `expected string eval (got ${String(v)})`);
  return v as string;
}

function evalBool(t: Node, env: EvalEnv = {}): boolean {
  const v = evalTerm(t, env);
  assert.equal(typeof v, "boolean", `expected boolean eval (got ${String(v)})`);
  return v as boolean;
}

const boolParam = (v: boolean | string): ParamFactory => (ctx) => ({
  c: { kind: "bool", t: typeof v === "string" ? ctx.Bool.const(v) : ctx.Bool.val(v) },
});

const tagOf = (ctx: Ctx, v: boolean | string) =>
  typeof v === "string" ? ctx.Bool.const(v) : ctx.Bool.val(v);

test("verif #10241: JS oracle matches real execution on every fixture export", () => {
  const cases: [string, (c: boolean) => string, string, string][] = [
    ["branchStrUndefIf", branchStrUndefIf, "undefined", "a"],
    ["branchStrNullIf", branchStrNullIf, "null", "a"],
    ["branchStrUndefTern", branchStrUndefTern, "a", "undefined"],
    ["branchNumUndefIf", branchNumUndefIf, "undefined", "7"],
    ["branchNumNullIf", branchNumNullIf, "null", "7"],
    ["branchBoolUndefIf", branchBoolUndefIf, "undefined", "true"],
    ["branchBoolNullIf", branchBoolNullIf, "null", "false"],
  ];
  for (const [name, fn, onTrue, onFalse] of cases) {
    assert.equal(fn(true), onTrue, `${name}(true)`);
    assert.equal(fn(false), onFalse, `${name}(false)`);
  }
  assert.equal(constNull(), "null");
  assert.equal(constUndefined(), "undefined");
  assert.equal(constTrue(), "true");
  assert.equal(constFalse(), "false");
  assert.equal(constPositiveInt(), "42");
  assert.equal(constNegativeDecimal(), "-2.5");
  assert.equal(constString(), "hi");
  assert.equal(noArg(), "");
  assert.equal(paramString("abc"), "abc");
  assert.equal(paramBool(true), "true");
  assert.equal(paramBool(false), "false");
  assert.equal(paramNum(123), "123");
  assert.equal(taggedObjectNull(true), "null");
  assert.equal(taggedArrayUndef(true), "undefined");
});

test("verif #10241: tagged conditional nullish receivers do not fold to the payload constant", () => {
  const cases: [string, (c: boolean) => string][] = [
    ["branchStrUndefIf", branchStrUndefIf],
    ["branchStrNullIf", branchStrNullIf],
    ["branchStrUndefTern", branchStrUndefTern],
    ["branchNumUndefIf", branchNumUndefIf],
    ["branchNumNullIf", branchNumNullIf],
    ["branchBoolUndefIf", branchBoolUndefIf],
    ["branchBoolNullIf", branchBoolNullIf],
  ];
  for (const [fn, oracle] of cases) {
    const t = strTermOf(fn, boolParam("c"));
    assert.equal(typeof t.c, "undefined", `${fn}: must not fold away the nullish arm (got ${String(t)})`);
    for (const c of [true, false]) {
      assert.equal(evalStr(t, { c }), oracle(c), `${fn} c=${c}`);
    }
  }
});

test("verif #10241: untagged constants keep exact JS ToString folding", () => {
  assert.equal(constStringOf("constNull"), "null");
  assert.equal(constStringOf("constUndefined"), "undefined");
  assert.equal(constStringOf("constTrue"), "true");
  assert.equal(constStringOf("constFalse"), "false");
  assert.equal(constStringOf("constPositiveInt"), "42");
  assert.equal(constStringOf("constNegativeDecimal"), "-2.5");
  assert.equal(constStringOf("constString"), "hi");
  assert.equal(constStringOf("noArg"), "");
});

test("verif #10241: untagged parameter values keep folding without degradation", () => {
  assert.equal(
    constStringOf("paramString", (ctx) => ({ x: { kind: "str", t: ctx.String.val("abc") } })),
    "abc",
  );
  const symStrT = strTermOf("paramString", (ctx) => ({ x: { kind: "str", t: ctx.String.const("s") } }));
  assert.equal(typeof symStrT.c, "undefined", "symbolic string stays symbolic");
  assert.equal(
    constStringOf("paramBool", (ctx) => ({ x: { kind: "bool", t: ctx.Bool.val(true) } })),
    "true",
  );
  assert.equal(
    constStringOf("paramBool", (ctx) => ({ x: { kind: "bool", t: ctx.Bool.val(false) } })),
    "false",
  );
  assert.equal(
    constStringOf("paramNum", (ctx) => ({ x: { kind: "num", t: ctx.Real.val(42) } })),
    "42",
  );
  const boolT = strTermOf("paramBool", (ctx) => ({ x: { kind: "bool", t: ctx.Bool.const("b") } }));
  assert.equal(typeof boolT.c, "undefined", "symbolic boolean renders as an ite");
  assert.equal(evalStr(boolT, { b: true }), "true");
  assert.equal(evalStr(boolT, { b: false }), "false");
  const numT = strTermOf("paramNum", (ctx) => ({ x: { kind: "num", t: ctx.Real.const("n") } }));
  assert.equal(typeof numT.c, "undefined", "symbolic number stays symbolic");
});

test("verif #10241: constant absence tags fold to the absent spelling", () => {
  const withTags = (tags: Record<string, boolean | string>): ParamFactory => (ctx) => {
    const x: Record<string, unknown> = { kind: "str", t: ctx.String.val("a") };
    for (const [k, v] of Object.entries(tags)) x[k] = tagOf(ctx, v);
    return { x: x as unknown as SymVal };
  };
  assert.equal(constStringOf("paramString", withTags({ undefUnder: true })), "undefined");
  assert.equal(constStringOf("paramString", withTags({ undefUnder: false })), "a");
  assert.equal(constStringOf("paramString", withTags({ nullUnder: true })), "null");
  assert.equal(constStringOf("paramString", withTags({ nullUnder: false })), "a");
  assert.equal(constStringOf("paramString", withTags({ nullUnder: false, undefUnder: true })), "undefined");
  assert.equal(constStringOf("paramString", withTags({ nullUnder: true, undefUnder: false })), "null");
});

test("verif #10241: symbolic absence tags render conditional null/undefined arms", () => {
  const tagged = (key: "nullUnder" | "undefUnder", tag: string): ParamFactory => (ctx) => ({
    x: { kind: "str", t: ctx.String.val("a"), [key]: ctx.Bool.const(tag) } as unknown as SymVal,
  });
  const nullT = strTermOf("paramString", tagged("nullUnder", "n"));
  assert.equal(typeof nullT.c, "undefined");
  assert.equal(evalStr(nullT, { n: true }), "null");
  assert.equal(evalStr(nullT, { n: false }), "a");
  const undefT = strTermOf("paramString", tagged("undefUnder", "u"));
  assert.equal(typeof undefT.c, "undefined");
  assert.equal(evalStr(undefT, { u: true }), "undefined");
  assert.equal(evalStr(undefT, { u: false }), "a");
});

test("verif #10241: unreadable absence tags degrade loudly instead of folding", () => {
  for (const key of ["nullUnder", "undefUnder"]) {
    const { r, degradations } = probe("paramString", (ctx) => ({
      x: { kind: "str", t: ctx.String.val("a"), [key]: "bogus" } as unknown as SymVal,
    }));
    assert.ok(r.ret && r.ret.kind === "any", `${key}: expected degraded any, got ${r.ret?.kind}`);
    assert.ok(
      degradations.some((d) => d.includes("unreadable nullish absence tag")),
      `${key}: expected loud degradation (got: ${degradations.join("; ")})`,
    );
  }
});

test("verif #10241: tagged non-scalar receivers degrade loudly", () => {
  for (const [fn, kind] of [["taggedObjectNull", "obj"], ["taggedArrayUndef", "arr"]] as const) {
    const { r, degradations } = probe(fn, boolParam("c"));
    assert.ok(r.ret && r.ret.kind === "any", `${fn}: expected degraded any, got ${r.ret?.kind}`);
    assert.ok(
      degradations.some((d) => d.includes(`tagged ${kind}`)),
      `${fn}: expected loud degradation (got: ${degradations.join("; ")})`,
    );
  }
});
