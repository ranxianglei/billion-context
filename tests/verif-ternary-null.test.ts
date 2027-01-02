/**
 * #10125 — verif translator ternary with a symbolic condition must preserve
 * null/undefined branches. `mergeVal`'s null-loses/undef-loses rules erased
 * the nullish arm, so `(c ? null : 5) === null` folded to const false and
 * `(c ? [1] : undefined) === undefined` folded to const false, with no
 * degradation recorded.
 *
 * Solver-free probes: translateFunction + term evaluation under assignments,
 * compared against real JS execution of the same fixture bodies (node:vm).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { translateFunction, type SymVal } from "../verif/symbolic.js";
import { newCtx, type Context } from "../verif/terms.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/verif-ternary-null.ts");

type TNode = { op?: string; c?: number | string | boolean; kids?: readonly TNode[]; toString(): string };
type TaggedVal = SymVal & { t?: TNode; undefUnder?: TNode; nullUnder?: TNode };

const fixtureSrc = readFileSync(FIXTURE, "utf8");
const fnNames = [...fixtureSrc.matchAll(/export function (\w+)/g)].map((m) => m[1]!);
const jsSrc = fixtureSrc.replace(
  /export function (\w+)\(([^)]*)\)\s*:[^{]+\{/g,
  (_m, name: string, params: string) => `function ${name}(${params.replace(/:\s*[^,)]+/g, "")}){`,
);
const real = vm.runInNewContext(`${jsSrc}\n;({${fnNames.join(",")}})`) as Record<string, (...args: boolean[]) => unknown>;

type ProbeResult = { ret: TaggedVal | null; degradations: string[] };

function probe(fn: string, params: (ctx: Context) => Record<string, SymVal>): ProbeResult {
  const ctx = newCtx();
  const r = translateFunction({ file: FIXTURE, function: fn, params: params(ctx), ctx }).exec();
  return {
    ret: r.ret as TaggedVal | null,
    degradations: r.degradations.filter((d) => !d.startsWith("template")),
  };
}

const boolParams = (ctx: Context, ...names: string[]): Record<string, SymVal> =>
  Object.fromEntries(names.map((n) => [n, { kind: "bool", t: ctx.Bool.const(n) } as SymVal]));

function ev(t: TNode, env: Record<string, boolean>): unknown {
  const kids = t.kids ?? [];
  if (kids.length === 0) {
    if (t.c !== undefined) return t.c;
    return env[t.op!];
  }
  if (t.op === "ite") return ev(kids[0]!, env) ? ev(kids[1]!, env) : ev(kids[2]!, env);
  if (t.op === "app1") {
    const f = kids[0]!.op!;
    const a = ev(kids[1]!, env);
    if (f === "not") return !a;
    throw new Error(`unhandled app1: ${f}`);
  }
  if (t.op === "app2") {
    const f = kids[0]!.op!;
    const a = ev(kids[1]!, env), b = ev(kids[2]!, env);
    if (f === "and") return Boolean(a) && Boolean(b);
    if (f === "or") return Boolean(a) || Boolean(b);
    if (f === "=") return a === b;
    if (f === "distinct") return a !== b;
    if (f === "+") return (a as number) + (b as number);
    throw new Error(`unhandled app2: ${f}`);
  }
  throw new Error(`unhandled op: ${t.op}`);
}

function assertBoolMatchesJs(fn: string, combos: boolean[][]): void {
  const arity = combos[0]!.length;
  const names = ["c", "d", "e"].slice(0, arity);
  const p = probe(fn, (ctx) => boolParams(ctx, ...names));
  assert.deepEqual(p.degradations, [], `${fn}: no degradations (got: ${p.degradations.join("; ")})`);
  assert.equal(p.ret?.kind, "bool", `${fn}: boolean result`);
  for (const combo of combos) {
    const env = Object.fromEntries(names.map((n, i) => [n, combo[i]!]));
    const model = ev(p.ret!.t!, env);
    const expected = real[fn]!(...combo);
    assert.equal(model, expected, `${fn}(${combo.map((b) => String(b)).join(",")}): model ${String(model)} vs JS ${String(expected)}`);
  }
}

function assertConstBool(fn: string, expected: boolean): void {
  const p = probe(fn, () => ({}));
  assert.deepEqual(p.degradations, [], `${fn}: no degradations`);
  assert.equal(p.ret?.kind, "bool", `${fn}: boolean result`);
  assert.equal(p.ret?.t?.c, expected, `${fn}: constant ${expected}`);
  assert.equal(real[fn]!(), expected, `${fn}: matches real JS`);
}

test("verif #10125: constant ternary conditions select a branch directly", () => {
  assertConstBool("constTrueNull", true);
  assertConstBool("constFalseNull", false);
  assertConstBool("constTrueUndef", true);
  assertConstBool("constFalseUndef", false);
});

test("verif #10125: null branch under a symbolic condition keeps a nullUnder tag", () => {
  const p = probe("pickNull", (ctx) => boolParams(ctx, "c"));
  assert.deepEqual(p.degradations, [], "pickNull: no degradations");
  assert.equal(p.ret?.kind, "num", "pickNull: value side stays a number");
  assert.equal(p.ret?.t?.c, 5, "pickNull: concrete arm preserved");
  assert.ok(p.ret?.nullUnder, "pickNull: null branch recorded on nullUnder");
  for (const c of [true, false]) {
    const isNull = ev(p.ret!.nullUnder!, { c });
    assert.equal(isNull, real.pickNull!(c) === null, `pickNull(${c}): nullUnder vs JS`);
  }
  assertBoolMatchesJs("nullEqNull", [[true], [false]]);
  assertBoolMatchesJs("nullNeNull", [[true], [false]]);
  assertBoolMatchesJs("nullEqUndef", [[true], [false]]);
  assertBoolMatchesJs("undefEqNull", [[true], [false]]);
});

test("verif #10125: undefined branch under a symbolic condition keeps an undefUnder tag", () => {
  const p = probe("pickUndef", (ctx) => boolParams(ctx, "c"));
  assert.deepEqual(p.degradations, [], "pickUndef: no degradations");
  assert.equal(p.ret?.kind, "num", "pickUndef: value side stays a number");
  assert.equal(p.ret?.t?.c, 5, "pickUndef: concrete arm preserved");
  assert.ok(p.ret?.undefUnder, "pickUndef: undefined branch recorded on undefUnder");
  for (const c of [true, false]) {
    const isUndef = ev(p.ret!.undefUnder!, { c });
    assert.equal(isUndef, real.pickUndef!(c) === undefined, `pickUndef(${c}): undefUnder vs JS`);
  }
  assertBoolMatchesJs("undefEqUndef", [[true], [false]]);
  assertBoolMatchesJs("undefNeUndef", [[true], [false]]);
});

test("verif #10125: array vs null keeps a nullUnder tag on the array value", () => {
  const p = probe("arrVsNullPick", (ctx) => boolParams(ctx, "c"));
  assert.deepEqual(p.degradations, [], "arrVsNullPick: no degradations");
  assert.equal(p.ret?.kind, "arr", "arrVsNullPick: value side stays an array");
  assert.ok(p.ret?.nullUnder, "arrVsNullPick: null branch recorded on nullUnder");
  for (const c of [true, false]) {
    const isNull = ev(p.ret!.nullUnder!, { c });
    assert.equal(isNull, real.arrVsNullPick!(c) === null, `arrVsNullPick(${c}): nullUnder vs JS`);
  }
  assertBoolMatchesJs("arrVsNullEqNull", [[true], [false]]);
});

test("verif #10125: array vs undefined cannot be tagged and degrades loudly", () => {
  const pick = probe("arrVsUndefPick", (ctx) => boolParams(ctx, "c"));
  assert.equal(pick.ret?.kind, "any", "arrVsUndefPick: unrepresentable merge yields any");
  assert.ok(pick.degradations.length > 0, "arrVsUndefPick: records a degradation");

  const eq = probe("arrVsUndefEqUndef", (ctx) => boolParams(ctx, "c"));
  assert.ok(eq.degradations.length > 0, "arrVsUndefEqUndef: records a degradation");
});

test("verif #10125: both non-nullish arms still merge normally", () => {
  const p = probe("plainMerge", (ctx) => boolParams(ctx, "c"));
  assert.deepEqual(p.degradations, [], "plainMerge: no degradations");
  assert.equal(p.ret?.kind, "num", "plainMerge: numeric result");
  assert.equal(p.ret?.nullUnder, undefined, "plainMerge: no nullUnder tag");
  assert.equal(p.ret?.undefUnder, undefined, "plainMerge: no undefUnder tag");
  for (const c of [true, false]) {
    assert.equal(ev(p.ret!.t!, { c }), real.plainMerge!(c), `plainMerge(${c}) vs JS`);
  }
  assertBoolMatchesJs("plainMergeEq", [[true], [false]]);

  const obj = probe("plainObjMerge", (ctx) => boolParams(ctx, "c"));
  assert.deepEqual(obj.degradations, [], "plainObjMerge: no degradations");
  for (const c of [true, false]) {
    assert.equal(ev(obj.ret!.t!, { c }), real.plainObjMerge!(c), `plainObjMerge(${c}) vs JS`);
  }
});

test("verif #10125: nested ternaries propagate the null tag through both conditions", () => {
  assertBoolMatchesJs("nestedNull", [[true, true], [true, false], [false, true], [false, false]]);
});

test("verif #10125: null vs undefined merge degrades loudly", () => {
  const pick = probe("nullVsUndefPick", (ctx) => boolParams(ctx, "c"));
  assert.equal(pick.ret?.kind, "any", "nullVsUndefPick: unrepresentable null/undefined merge yields any");
  assert.ok(pick.degradations.length > 0, "nullVsUndefPick: records a degradation");

  const eq = probe("nullVsUndefEqUndef", (ctx) => boolParams(ctx, "c"));
  assert.ok(eq.degradations.length > 0, "nullVsUndefEqUndef: records a degradation");
});

test("verif #10125: truthiness of maybe-null/undefined scalars follows the tag", () => {
  assertBoolMatchesJs("nullTruthy", [[true], [false]]);
  assertBoolMatchesJs("undefStrTruthy", [[true], [false]]);
  assertBoolMatchesJs("nullStrTruthy", [[true], [false]]);
});

test("verif #10125: identical null arms fold to a plain null", () => {
  const p = probe("bothNull", (ctx) => boolParams(ctx, "c"));
  assert.deepEqual(p.degradations, [], "bothNull: no degradations");
  assert.equal(p.ret?.kind, "null", "bothNull: both arms null");
  assert.equal(real.bothNull!(true), null);
});

test("verif #10125: nested null arm vs undefined arm keeps both tags gated by their own conditions", () => {
  const combos2: boolean[][] = [[true, true], [true, false], [false, true], [false, false]];
  const p = probe("dualPick", (ctx) => boolParams(ctx, "c", "d"));
  assert.deepEqual(p.degradations, [], "dualPick: no degradations");
  assert.equal(p.ret?.kind, "num", "dualPick: value side stays a number");
  assert.equal(p.ret?.t?.c, 5, "dualPick: concrete arm preserved");
  assert.ok(p.ret?.nullUnder, "dualPick: null branch recorded on nullUnder");
  assert.ok(p.ret?.undefUnder, "dualPick: undefined branch recorded on undefUnder");
  for (const [c, d] of combos2) {
    const env = { c: c!, d: d! };
    const isNull = ev(p.ret!.nullUnder!, env);
    const isUndef = ev(p.ret!.undefUnder!, env);
    const actual = real.dualPick!(c!, d!);
    assert.equal(isNull, actual === null, `dualPick(${c},${d}): nullUnder vs JS`);
    assert.equal(isUndef, actual === undefined, `dualPick(${c},${d}): undefUnder vs JS`);
  }
  assertBoolMatchesJs("dualEqNull", combos2);
  assertBoolMatchesJs("dualEqUndef", combos2);
  assertBoolMatchesJs("dualNeNull", combos2);
  assertBoolMatchesJs("dualLooseEqNull", combos2);

  const combos3: boolean[][] = [];
  for (const c of [true, false]) for (const d of [true, false]) for (const e of [true, false]) combos3.push([c, d, e]);
  assertBoolMatchesJs("dualTripleEqNull", combos3);
  assertBoolMatchesJs("dualTripleEqUndef", combos3);
});
