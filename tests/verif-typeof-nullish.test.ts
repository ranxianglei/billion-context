/**
 * #10238 — verif `typeof` ignored the nullUnder absence tag.
 *
 * The typeof handler read only undefUnder, so a scalar merged with a null
 * arm (`let x: number | null = 5; if (c) x = null; typeof x`) folded constant
 * "number" while real JS returns "object" on the null path (typeof null ===
 * "object"). The handler must model BOTH absence tags as an ite (null →
 * "object", undefined → "undefined", otherwise the payload's base type) and
 * degrade loudly when a tag is unreadable instead of folding a wrong constant.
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
  branchNumNull,
  branchNumNullEqNumber,
  branchStrUndef,
  branchStrUndefEqString,
  paramTypeof,
  knownNumber,
  knownString,
  knownNull,
  knownUndefined,
  knownObject,
  knownArray,
} from "./fixtures/verif-typeof-nullish.js";

const file = resolve(import.meta.dirname, "fixtures/verif-typeof-nullish.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };

function probeRaw(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, degradations };
}

function strTermOf(fn: string, makeParams?: (ctx: Ctx) => Record<string, SymVal>): Node {
  const { r, degradations } = probeRaw(fn, makeParams);
  assert.deepEqual(degradations, [], `${fn}: no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(r.ret, `${fn}: returns a value`);
  assert.equal(r.ret!.kind, "str", `${fn}: returns a str term`);
  return (r.ret as { kind: "str"; t: Node }).t;
}

function boolTermOf(fn: string, makeParams?: (ctx: Ctx) => Record<string, SymVal>): Node {
  const { r, degradations } = probeRaw(fn, makeParams);
  assert.deepEqual(degradations, [], `${fn}: no degradations expected (got: ${degradations.join("; ")})`);
  assert.ok(r.ret, `${fn}: returns a value`);
  assert.equal(r.ret!.kind, "bool", `${fn}: returns a bool term`);
  return (r.ret as { kind: "bool"; t: Node }).t;
}

function strConstOf(fn: string, makeParams?: (ctx: Ctx) => Record<string, SymVal>): string {
  const t = strTermOf(fn, makeParams);
  assert.equal(typeof t.c, "string", `${fn}: expected a folded string constant (got ${String(t)})`);
  return t.c as string;
}

function boolConstOf(fn: string, makeParams?: (ctx: Ctx) => Record<string, SymVal>): boolean {
  const t = boolTermOf(fn, makeParams);
  assert.equal(typeof t.c, "boolean", `${fn}: expected a folded boolean constant (got ${String(t)})`);
  return t.c as boolean;
}

function evalTerm(t: Node, env: Record<string, boolean>): boolean | string {
  if (t.c !== undefined) return t.c as boolean | string;
  if (t.kids.length === 0) {
    if (t.op in env) return env[t.op]!;
    throw new Error(`unexpected term leaf ${t.op}`);
  }
  if (t.op === "ite") {
    return evalTerm(t.kids[0]!, env) ? evalTerm(t.kids[1]!, env) : evalTerm(t.kids[2]!, env);
  }
  const fn = t.kids[0]!.op;
  const arg = (i: number) => evalTerm(t.kids[i]!, env);
  if (fn === "not") return !(arg(1) as boolean);
  if (fn === "and") return (arg(1) as boolean) && (arg(2) as boolean);
  if (fn === "or") return (arg(1) as boolean) || (arg(2) as boolean);
  if (fn === "=") return arg(1) === arg(2);
  if (fn === "distinct") return arg(1) !== arg(2);
  throw new Error(`unexpected boolean term fn ${fn}`);
}

function evalStr(t: Node, env: Record<string, boolean> = {}): string {
  const v = evalTerm(t, env);
  assert.equal(typeof v, "string", `expected a string evaluation (got ${String(v)})`);
  return v as string;
}

function evalBool(t: Node, env: Record<string, boolean> = {}): boolean {
  const v = evalTerm(t, env);
  assert.equal(typeof v, "boolean", `expected a boolean evaluation (got ${String(v)})`);
  return v as boolean;
}

const cParam = (v: boolean | "sym") => (ctx: Ctx): Record<string, SymVal> => ({
  c: { kind: "bool", t: v === "sym" ? ctx.Bool.const("c") : ctx.Bool.val(v) },
});

const rawNumWith = (tags: Record<string, unknown>) => (ctx: Ctx): Record<string, SymVal> => ({
  x: { kind: "num", t: ctx.Real.val(5), ...tags } as unknown as SymVal,
});

const boolConstTag = (ctx: Ctx, key: string, v: boolean | "sym") =>
  v === "sym" ? ctx.Bool.const(key === "nullUnder" ? "n" : "u") : ctx.Bool.val(v);

const numWith = (tags: Record<string, boolean | "sym">) => (ctx: Ctx): Record<string, SymVal> =>
  rawNumWith(Object.fromEntries(Object.entries(tags).map(([k, v]) => [k, boolConstTag(ctx, k, v)])))(ctx);

test("verif #10238: JS oracle matches real execution on every fixture export", () => {
  assert.equal(branchNumNull(true), "object");
  assert.equal(branchNumNull(false), "number");
  assert.equal(branchNumNullEqNumber(true), false);
  assert.equal(branchNumNullEqNumber(false), true);
  assert.equal(branchStrUndef(true), "undefined");
  assert.equal(branchStrUndef(false), "string");
  assert.equal(branchStrUndefEqString(true), false);
  assert.equal(branchStrUndefEqString(false), true);

  assert.equal(paramTypeof(null), "object");
  assert.equal(paramTypeof(5), "number");
  assert.equal(knownNumber(5), "number");
  assert.equal(knownString("s"), "string");
  assert.equal(knownNull(), "object");
  assert.equal(knownUndefined(), "undefined");
  assert.equal(knownObject(), "object");
  assert.equal(knownArray(), "object");
});

test("verif #10238: known non-nullish values keep folding their typeof constant", () => {
  assert.equal(strConstOf("knownNumber", (ctx) => ({ x: { kind: "num", t: ctx.Real.val(5) } })), "number");
  assert.equal(strConstOf("knownString", (ctx) => ({ x: { kind: "str", t: ctx.String.val("s") } })), "string");
  assert.equal(strConstOf("knownNull"), "object");
  assert.equal(strConstOf("knownUndefined"), "undefined");
  assert.equal(strConstOf("knownObject"), "object");
  assert.equal(strConstOf("knownArray"), "object");
  assert.equal(strConstOf("paramTypeof", (ctx) => ({ x: { kind: "num", t: ctx.Real.val(5) } })), "number");
  assert.equal(strConstOf("paramTypeof", (ctx) => ({ x: { kind: "str", t: ctx.String.val("s") } })), "string");
});

test("verif #10238: typeof (number | null) follows the null branch", () => {
  assert.equal(strConstOf("branchNumNull", cParam(true)), "object");
  assert.equal(strConstOf("branchNumNull", cParam(false)), "number");

  const t = strTermOf("branchNumNull", cParam("sym"));
  assert.notEqual(typeof t.c, "string", "symbolic condition must not fold to a constant type name");
  assert.equal(evalStr(t, { c: true }), "object", "c=true is the null arm (typeof null === 'object')");
  assert.equal(evalStr(t, { c: false }), "number", "c=false is the payload arm");
});

test("verif #10238: typeof (number | null) === 'number' is not a constant true", () => {
  assert.equal(boolConstOf("branchNumNullEqNumber", cParam(true)), false);
  assert.equal(boolConstOf("branchNumNullEqNumber", cParam(false)), true);

  const t = boolTermOf("branchNumNullEqNumber", cParam("sym"));
  assert.notEqual(typeof t.c, "boolean", "symbolic comparison must not fold to a constant");
  assert.equal(evalBool(t, { c: true }), false, "c=true: typeof null === 'object'");
  assert.equal(evalBool(t, { c: false }), true, "c=false: typeof 5 === 'number'");
});

test("verif #10238: typeof (string | undefined) follows the undefined branch", () => {
  assert.equal(strConstOf("branchStrUndef", cParam(true)), "undefined");
  assert.equal(strConstOf("branchStrUndef", cParam(false)), "string");

  const t = strTermOf("branchStrUndef", cParam("sym"));
  assert.notEqual(typeof t.c, "string", "symbolic condition must not fold to a constant type name");
  assert.equal(evalStr(t, { c: true }), "undefined", "c=true is the undefined arm");
  assert.equal(evalStr(t, { c: false }), "string", "c=false is the payload arm");
});

test("verif #10238: typeof (string | undefined) === 'string' is not a constant true", () => {
  assert.equal(boolConstOf("branchStrUndefEqString", cParam(true)), false);
  assert.equal(boolConstOf("branchStrUndefEqString", cParam(false)), true);

  const t = boolTermOf("branchStrUndefEqString", cParam("sym"));
  assert.notEqual(typeof t.c, "boolean", "symbolic comparison must not fold to a constant");
  assert.equal(evalBool(t, { c: true }), false, "c=true: typeof undefined === 'undefined'");
  assert.equal(evalBool(t, { c: false }), true, "c=false: typeof 's' === 'string'");
});

test("verif #10238: nullUnder/undefUnder params yield an ite on typeof", () => {
  assert.equal(strConstOf("paramTypeof", numWith({ nullUnder: true })), "object");
  assert.equal(strConstOf("paramTypeof", numWith({ nullUnder: false })), "number");
  assert.equal(strConstOf("paramTypeof", numWith({ undefUnder: true })), "undefined");
  assert.equal(strConstOf("paramTypeof", numWith({ undefUnder: false })), "number");

  const n = strTermOf("paramTypeof", (ctx) => ({
    x: { kind: "num", t: ctx.Real.val(5), nullUnder: ctx.Bool.const("n") } as unknown as SymVal,
  }));
  assert.notEqual(typeof n.c, "string", "symbolic nullUnder must not fold");
  assert.equal(evalStr(n, { n: true }), "object");
  assert.equal(evalStr(n, { n: false }), "number");

  const u = strTermOf("paramTypeof", (ctx) => ({
    x: { kind: "num", t: ctx.Real.val(5), undefUnder: ctx.Bool.const("u") } as unknown as SymVal,
  }));
  assert.notEqual(typeof u.c, "string", "symbolic undefUnder must not fold");
  assert.equal(evalStr(u, { u: true }), "undefined");
  assert.equal(evalStr(u, { u: false }), "number");

  const both = strTermOf("paramTypeof", (ctx) => ({
    x: {
      kind: "num",
      t: ctx.Real.val(5),
      nullUnder: ctx.Bool.const("n"),
      undefUnder: ctx.Bool.const("u"),
    } as unknown as SymVal,
  }));
  assert.notEqual(typeof both.c, "string", "both symbolic tags must not fold");
  assert.equal(evalStr(both, { n: true, u: false }), "object");
  assert.equal(evalStr(both, { n: false, u: true }), "undefined");
  assert.equal(evalStr(both, { n: false, u: false }), "number");
});

test("verif #10238: absence tags on obj/arr never flip typeof object to null", () => {
  const objNull = strTermOf("paramTypeof", (ctx) => ({
    x: { kind: "obj", fields: new Map(), nullUnder: ctx.Bool.const("n") } as SymVal,
  }));
  assert.equal(objNull.c, "object", "typeof null and typeof {} are both 'object'");

  const objUndef = strTermOf("paramTypeof", (ctx) => ({
    x: { kind: "obj", fields: new Map(), undefUnder: ctx.Bool.const("u") } as unknown as SymVal,
  }));
  assert.notEqual(typeof objUndef.c, "string", "symbolic undefUnder on obj must not fold");
  assert.equal(evalStr(objUndef, { u: true }), "undefined");
  assert.equal(evalStr(objUndef, { u: false }), "object");

  const arrUndef = strTermOf("paramTypeof", (ctx) => ({
    x: { kind: "arr", elems: [], len: ctx.Real.val(0), undefUnder: ctx.Bool.const("u") } as unknown as SymVal,
  }));
  assert.notEqual(typeof arrUndef.c, "string", "symbolic undefUnder on arr must not fold");
  assert.equal(evalStr(arrUndef, { u: true }), "undefined");
  assert.equal(evalStr(arrUndef, { u: false }), "object");
});

test("verif #10238: unreadable absence tags degrade loudly instead of folding", () => {
  const cases: Array<Record<string, unknown>> = [
    { nullUnder: true },
    { nullUnder: "bad" },
    { nullUnder: { c: true } },
    { undefUnder: 42 },
  ];
  for (const tags of cases) {
    const { r, degradations } = probeRaw("paramTypeof", rawNumWith(tags));
    assert.ok(
      degradations.some((d) => d.includes("typeof unreadable absence tag")),
      `expected unreadable-tag degradation for ${JSON.stringify(tags)} (got: ${degradations.join("; ") || "none"})`,
    );
    assert.equal(r.ret?.kind, "str", "unreadable tag yields an opaque string, not a folded type name");
    assert.equal(
      typeof (r.ret as { t?: Node } | null)?.t?.c,
      "undefined",
      "opaque typeof result must not be a concrete type-name constant",
    );
  }
});

test("verif #10238: degraded any value still degrades loudly", () => {
  const { r, degradations } = probeRaw("paramTypeof", () => ({ x: { kind: "any" } }));
  assert.ok(
    degradations.some((d) => d.includes("typeof of a degraded value")),
    `expected degraded-value degradation (got: ${degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "str");
  assert.equal(typeof (r.ret as { t?: Node } | null)?.t?.c, "undefined");
});
