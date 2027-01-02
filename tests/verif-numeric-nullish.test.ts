/**
 * #10239 — numeric operators, Math.*, unary minus and update expressions
 * ignored conditional nullish tags (nullUnder / undefUnder) and silently
 * folded the present-arm constant (`x * 2` → 10 even when x could be null,
 * `x > 3` → true, `Math.abs(x)` → 5, `x + 1` / `-x` / `x++` → 6 / -5 / 5).
 *
 * JS ToNumber: null → 0 (folded into the term), undefined → NaN
 * (unrepresentable in the Real model → loud degradation, never a constant).
 * Solver-free probes: translateFunction + term evaluation under c=true/false,
 * checked against real JS execution of the same fixture bodies (node:vm).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { translateFunction, type SymVal } from "../verif/symbolic.js";
import { newCtx, type Context } from "../verif/terms.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/verif-numeric-nullish.ts");

type TNode = { op?: string; c?: number | string | boolean; kids?: readonly TNode[] };
type TaggedVal = SymVal & { t?: TNode; nullUnder?: TNode; undefUnder?: TNode };

const fixtureSrc = readFileSync(FIXTURE, "utf8");
const fnNames = [...fixtureSrc.matchAll(/export function (\w+)/g)].map((m) => m[1]!);
const jsSrc = fixtureSrc
  .replace(
    /export function (\w+)\(([^)]*)\)\s*:[^{]+\{/g,
    (_m, name: string, params: string) => `function ${name}(${params.replace(/:\s*[^,)]+/g, "")}){`,
  )
  .replace(/\blet (\w+)\s*:\s*[^=]+=/g, "let $1 =")
  .replace(/ as unknown as number/g, "");
const real = vm.runInNewContext(`${jsSrc}\n;({${fnNames.join(",")}})`) as Record<string, (...args: boolean[]) => unknown>;

function probe(fn: string, symbolicC = true): { ret: TaggedVal | null; degradations: string[] } {
  const ctx = newCtx();
  const params: Record<string, SymVal> = symbolicC ? { c: { kind: "bool", t: ctx.Bool.const("c") } } : {};
  const r = translateFunction({ file: FIXTURE, function: fn, params, ctx }).exec();
  return {
    ret: r.ret as TaggedVal | null,
    degradations: r.degradations.filter((d) => !d.startsWith("template")),
  };
}

function ev(t: TNode, env: Record<string, boolean>): number | boolean {
  if (t.c !== undefined) return t.c as number | boolean;
  const kids = t.kids ?? [];
  if (kids.length === 0) {
    const v = env[t.op!];
    if (v === undefined) throw new Error(`unbound term ${String(t.op)}`);
    return v;
  }
  if (t.op === "ite") return ev(kids[0]!, env) ? ev(kids[1]!, env) : ev(kids[2]!, env);
  if (t.op === "app1") {
    const f = kids[0]!.op!;
    const a = ev(kids[1]!, env);
    if (f === "not") return !a;
    if (f === "-") return -(a as number);
    throw new Error(`unhandled app1: ${f}`);
  }
  if (t.op === "app2") {
    const f = kids[0]!.op!;
    const a = ev(kids[1]!, env), b = ev(kids[2]!, env);
    if (f === "and") return Boolean(a) && Boolean(b);
    if (f === "or") return Boolean(a) || Boolean(b);
    if (f === "=") return a === b;
    if (f === "distinct") return a !== b;
    if (f === "<") return (a as number) < (b as number);
    if (f === "<=") return (a as number) <= (b as number);
    if (f === ">") return (a as number) > (b as number);
    if (f === ">=") return (a as number) >= (b as number);
    if (f === "+") return (a as number) + (b as number);
    if (f === "-") return (a as number) - (b as number);
    if (f === "*") return (a as number) * (b as number);
    if (f === "/") return (a as number) / (b as number);
    throw new Error(`unhandled app2: ${f}`);
  }
  throw new Error(`unhandled op: ${String(t.op)}`);
}

test("verif #10239: conditionally null operands fold with JS ToNumber(null) = 0", () => {
  const cases: Array<{ fn: string; kind: "num" | "bool"; expectTrue: number | boolean; expectFalse: number | boolean }> = [
    { fn: "nullMul", kind: "num", expectTrue: 0, expectFalse: 10 },
    { fn: "nullGt", kind: "bool", expectTrue: false, expectFalse: true },
    { fn: "nullAbs", kind: "num", expectTrue: 0, expectFalse: 5 },
    { fn: "nullMin", kind: "num", expectTrue: 0, expectFalse: 2 },
    { fn: "nullPostInc", kind: "num", expectTrue: 0, expectFalse: 5 },
    { fn: "nullIncRead", kind: "num", expectTrue: 1, expectFalse: 6 },
  ];
  for (const { fn, kind, expectTrue, expectFalse } of cases) {
    const p = probe(fn);
    assert.deepEqual(p.degradations, [], `${fn}: no degradations (got: ${p.degradations.join("; ")})`);
    assert.equal(p.ret?.kind, kind, `${fn}: result kind ${kind}`);
    assert.equal(p.ret?.nullUnder, undefined, `${fn}: definite numeric result drops the null arm`);
    for (const [c, expected] of [[true, expectTrue], [false, expectFalse]] as const) {
      assert.equal(real[fn]!(c), expected, `${fn}(${String(c)}): JS oracle matches expected value`);
      assert.equal(
        ev(p.ret!.t!, { c }),
        expected,
        `${fn}(c=${String(c)}): model ${String(ev(p.ret!.t!, { c }))} vs JS ${String(expected)}`,
      );
    }
  }
});

test("verif #10239: conditionally undefined operands degrade loudly (JS NaN), never fold", () => {
  const cases: Array<{ fn: string; presentValue: number }> = [
    { fn: "undefAdd", presentValue: 6 },
    { fn: "undefNeg", presentValue: -5 },
    { fn: "undefPostInc", presentValue: 5 },
    { fn: "undefIncRead", presentValue: 6 },
  ];
  for (const { fn, presentValue } of cases) {
    const p = probe(fn);
    assert.ok(
      p.degradations.some((d) => d.includes("conditionally undefined") && d.includes("NaN")),
      `${fn}: expected a conditionally-undefined NaN degradation (got: ${p.degradations.join("; ") || "none"})`,
    );
    assert.equal(p.ret?.kind, "num", `${fn}: still number-typed`);
    assert.equal(p.ret?.t?.c, undefined, `${fn}: degraded result must not fold to a constant`);
    assert.equal(real[fn]!(false), presentValue, `${fn}(false): JS present-arm value`);
    assert.ok(Number.isNaN(real[fn]!(true) as number), `${fn}(true): JS undefined arm is NaN`);
  }
});

test("verif #10239: untagged numeric controls keep exact behavior without degradations", () => {
  const cases: Array<{ fn: string; kind: "num" | "bool"; value: number | boolean }> = [
    { fn: "plainMul", kind: "num", value: 10 },
    { fn: "plainGt", kind: "bool", value: true },
    { fn: "plainAbs", kind: "num", value: 5 },
    { fn: "plainPostInc", kind: "num", value: 5 },
    { fn: "plainIncRead", kind: "num", value: 6 },
  ];
  for (const { fn, kind, value } of cases) {
    const p = probe(fn, false);
    assert.deepEqual(p.degradations, [], `${fn}: no degradations (got: ${p.degradations.join("; ")})`);
    assert.equal(p.ret?.kind, kind, `${fn}: result kind ${kind}`);
    assert.equal(p.ret?.t?.c, value, `${fn}: constant ${String(value)}`);
    assert.equal(real[fn]!(), value, `${fn}: matches real JS`);
  }
});

test("verif #10239: negative control — unrepresentable tagged remainder degrades loudly", () => {
  const p = probe("nullMod");
  assert.ok(
    p.degradations.some((d) => d.includes("conditionally null")),
    `nullMod: expected a loud degradation (got: ${p.degradations.join("; ") || "none"})`,
  );
  assert.equal(p.ret?.kind, "num", "nullMod: still number-typed");
  assert.equal(p.ret?.t?.c, undefined, "nullMod: must not fold to the present-arm remainder 1");
  assert.equal(real.nullMod!(true), 0, "nullMod(true): JS null % 2 = 0");
  assert.equal(real.nullMod!(false), 1, "nullMod(false): JS 5 % 2 = 1");
});
